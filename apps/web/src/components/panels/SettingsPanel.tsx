import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  Bell,
  FileText,
  Brain,
  Users,
  Settings,
  FolderKanban,
  Github,
  BarChart3,
  Plus,
  Trash2,
  Shuffle,
  Upload,
  Check,
  AlertCircle,
  ChevronDown,
  Loader2,
  Unlink,
  RefreshCw,
  Palette,
  Sun,
  Moon,
  Monitor,
  User,
  LogOut,
  Pencil,
  Bug,
  Info,
  Plug,
  Copy,
  KeyRound,
  Wand2,
  CreditCard,
  Server,
  Sparkles,
  ScanSearch,
  SquareTerminal,
  Keyboard,
  Box,
  Search,
} from 'lucide-react';
import { SkillsSettings } from './SkillsSettings';
import { InstructionsSettings } from './InstructionsSettings';
import { RepositoryInstructionsSection } from '../settings/RepositoryInstructionsSection';
import { MemorySection } from '../settings/MemorySection';
import { SandboxSetupSettings } from '../settings/sections/SandboxSetupSettings';
import { SettingsPage, SettingsSection as SettingsSectionCard } from '../ui/settings';
import { AgentModelDefaults } from '../settings/AgentModelDefaults';
import { FleetAgentOrder } from '../settings/FleetAgentOrder';
import { ApiTokensSettings } from '../settings/sections/ApiTokensSettings';
import { DeveloperInternals } from './DeveloperInternals';
import { TeamSettings } from './TeamBilling';
import { TeamsSettings } from '../settings/sections/TeamsSettings';
import { BillingSettings } from '../settings/sections/BillingSettings';
import { BuildInfo } from './BuildInfo';
import { highlightsForSurface, posthogCodeRetired } from '@talyn/shared';
import { errorCode, useSignInAbandon } from '../../lib/signInFunnel';
import { ApiError, api, GitHubRepo, getMcpEndpoint, loadAllRepos, mergeRepos } from '../../lib/api';
import { toast } from '../../stores/toast';
import { getSupabase, isSupabaseConfigured } from '../../lib/supabase';
import { setLogoutReason } from '../../lib/logoutReason';
import { downscaleImage } from '../../lib/imageDownscale';
import { cn } from '../../lib/utils';
import { formatKeys } from '../../lib/shortcuts';
import { FleetAgentMark } from '../../lib/providerMeta';
import { maybeHandleBillingLimit } from '../../stores/billing';
import { Button } from '../ui/button';
import { ConfirmDialog } from '../ui/confirm-dialog';
import { Input } from '../ui/input';
import { Card } from '../ui/card';
import { CodeReviewSettingsCard } from './codeReview/CodeReviewSettingsCard';
import { Badge } from '../ui/badge';
import { ScrollArea } from '../ui/scroll-area';
import { WorkspaceLogo } from '../widgets/WorkspaceLogo';
import {
  GetKeyLink,
  POSTHOG_API_KEYS_URL,
  CLAUDE_SETUP_TOKEN_URL,
  POSTHOG_KEY_SCOPE_NOTE,
} from '../widgets/GetKeyLink';
import { GithubInstallStatus } from '../widgets/GithubInstallStatus';
import {
  PostHogCodeRetiredNotice,
  usePostHogCodeOffered,
  usePostHogCodeRetiringNotice,
} from '../widgets/PostHogCodeRetirement';
import { useGithubInstallations } from '../../hooks/useGithubInstallations';
import { useIsDevBuild } from '../../hooks/useIsDevBuild';
import { isOwnerCovered, parseRepoInput } from '../../lib/githubInstall';
import { WebRepoRow } from '../settings/RepositoryRow';
import { openExternal, prepareSignInWindow } from '../../lib/openExternal';
import { openGithubAppFlow } from '../../lib/githubInstall';
import { APP_VERSION } from '../../lib/env';
import type {
  WorkspaceLogo as WorkspaceLogoData,
  Workspace,
  McpToken,
  FleetAccountsResponse,
} from '@talyn/shared';
import { FleetAccountsList } from '../settings/FleetAccountsList';
import { SessionsSettings } from '../settings/sections/SessionsSettings';
import { NotificationsSettings } from '../settings/sections/NotificationsSettings';
import { ShortcutsSettings } from '../settings/sections/ShortcutsSettings';
import {
  POSTHOG_CODE_MODELS,
  DEFAULT_POSTHOG_CODE_MODEL_ID,
  defaultFleetModelForAgent,
  storedFleetModelForAgent,
  isStoredFleetModelId,
  fleetAgentForModel,
  parseAutoKeepMergeableLabels,
  type FleetAgent,
} from '@talyn/shared';
import { useWorkspaceStore, type SettingsSection, type Theme } from '../../stores/workspace';
import { useBillingStore } from '../../stores/billing';
import { useWorkspaceActions } from '../../hooks/useApi';
import { useAuth } from '../auth/AuthProvider';
import {
  trackEvent,
  isAnalyticsConfigured,
  getAnalyticsOptOut,
  setAnalyticsOptOut,
} from '../../lib/analytics';
import {
  REPO_CACHE_TTL_MS,
  readRepoCache,
  writeRepoCache,
  formatAge,
} from '../../lib/repoCache';

const SETTINGS_SEARCH_TERMS: Record<SettingsSection, string> = {
  sessions: 'defaults runtime agent model reasoning effort plan mode internet access archive idle branch prefix sidebar order usage limits',
  shortcuts: 'keyboard hotkeys keys navigation',
  workspace: 'name logo repositories GitHub delete code review',
  sandboxSetup: 'dotfiles setup steps install commands branch repository',
  integrations: 'agents integrations GitHub Anthropic Claude Codex Antigravity PostHog providers API keys connect default models',
  skills: 'SKILL.md local repository workspace tools',
  instructions: 'AGENTS.md CLAUDE.md prompts templates plan implement review fix repository files',
  memory: 'notes session remember forget review clean up cleanup schedule overlap contradict',
  codeReview: 'automatic reviews depth reviewers attention findings fixes inline comments summary',
  notifications: 'alerts browser phone mobile push agent finishes merge queue blocked quiet hours timezone away',
  account: 'email sign out privacy analytics usage data session replays',
  billing: 'plan usage box hours limits upgrade invoices orders payment auto top-up balance',
  teams: 'members roles invite spaces home workspace seats',
  appearance: 'theme light dark system look',
  developer: 'build version commit GitHub rate limits events account delete data local storage',
  mcp: 'Claude Desktop Claude Code token command model context protocol',
  apiTokens: 'developer API access keys token scopes expiry revoke',
  about: 'version update changelog release notes software',
};

export function SettingsPanel() {
  // Section lives in the store so other surfaces (e.g. the sidebar cloud-provider
  // status, the per-task "Set default" action) can deep-link to a section.
  const activeSection = useWorkspaceStore((s) => s.settingsSection);
  const setActiveSection = useWorkspaceStore((s) => s.setSettingsSection);
  const features = useWorkspaceStore((s) => s.features);
  const billingStatus = useBillingStore((s) => s.status);
  const [search, setSearch] = useState('');


  const sections = [
    { id: 'workspace' as const, icon: FolderKanban, label: 'Workspace' },
    ...(features?.workbenches === true
      ? [{ id: 'sandboxSetup' as const, icon: Box, label: 'Sandbox setup' }]
      : []),
    { id: 'sessions' as const, icon: SquareTerminal, label: 'Sessions' },
    { id: 'shortcuts' as const, icon: Keyboard, label: 'Shortcuts' },
    { id: 'integrations' as const, icon: Settings, label: 'Agents' },
    { id: 'skills' as const, icon: Wand2, label: 'Skills' },
    { id: 'instructions' as const, icon: FileText, label: 'Instructions' },
    ...(features?.workbenches === true
      ? [{ id: 'memory' as const, icon: Brain, label: 'Memory' }]
      : []),
    { id: 'codeReview' as const, icon: ScanSearch, label: 'Code review' },

    { id: 'account' as const, icon: User, label: 'Account' },
    { id: 'notifications' as const, icon: Bell, label: 'Notifications' },
    { id: 'billing' as const, icon: CreditCard, label: 'Billing' },
    // Drawn for anyone the flag offers teams to, and for anyone already on a
    // team whatever the flag says: a seated member must always be able to
    // see who pays for them, and leave.
    // With Spaces the section is Teams: members, spaces and, below, the seats.
    ...(features?.spaces === true
      ? [{ id: 'teams' as const, icon: Users, label: 'Teams' }]
      : features?.teams === true || billingStatus?.team
        ? [{ id: 'teams' as const, icon: Users, label: 'Team' }]
        : []),
    { id: 'appearance' as const, icon: Palette, label: 'Appearance' },
    { id: 'developer' as const, icon: Bug, label: 'Developer' },
    { id: 'mcp' as const, icon: Plug, label: 'Talyn MCP server' },
    // The body also lists existing tokens when the flag is off, but the nav
    // entry follows the flag.
    ...(features?.publicApi === true
      ? [{ id: 'apiTokens' as const, icon: KeyRound, label: 'API tokens' }]
      : []),
    { id: 'about' as const, icon: Info, label: 'About' },
  ];

  const searchTerms = search.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const filteredSections = sections.filter((section) => {
    if (searchTerms.length === 0) return true;
    const text = `${section.label} ${SETTINGS_SEARCH_TERMS[section.id]}`.toLocaleLowerCase();
    return searchTerms.every((term) => text.includes(term));
  });

  return (
    <div className="flex h-full">
      {/* Settings Navigation */}
      <div className="w-56 border-r flex flex-col">
        <div className="app-region-drag p-4 border-b">
          <h2 className="text-lg font-semibold flex items-center gap-2">
            <Settings className="w-5 h-5" />
            Settings
          </h2>
        </div>
        <nav className="flex min-h-0 flex-1 flex-col" aria-label="Settings sections">
          <div className="border-b p-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <input
                type="search"
                aria-label="Search settings"
                placeholder="Search settings"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') setSearch('');
                }}
                className="h-8 w-full rounded-md border border-input bg-background pl-8 pr-2 text-sm outline-none placeholder:text-muted-foreground focus:ring-1 focus:ring-ring"
              />
            </div>
          </div>
          <div className="flex-1 space-y-1 overflow-y-auto p-2">
            {filteredSections.map((section) => (
              <Button
                key={section.id}
                variant={activeSection === section.id ? 'secondary' : 'ghost'}
                className="w-full justify-start gap-2"
                onClick={() => setActiveSection(section.id)}
              >
                <section.icon className="w-4 h-4" />
                {section.label}
              </Button>
            ))}
            {filteredSections.length === 0 && (
              <p role="status" className="px-2 py-3 text-xs text-muted-foreground">
                No settings found.
              </p>
            )}
          </div>
        </nav>
      </div>

      {/* Settings Content */}
      <div className="flex-1 overflow-hidden">
        <ScrollArea className="h-full">
          <div className="p-6 max-w-2xl">
            {activeSection === 'workspace' && <WorkspaceSettings />}
            {activeSection === 'sandboxSetup' && features?.workbenches === true && <SandboxSetupSettings />}
            {activeSection === 'sessions' && <SessionsSettings />}
            {activeSection === 'shortcuts' && <ShortcutsSettings />}
            {activeSection === 'integrations' && <IntegrationsSettings />}
            {activeSection === 'skills' && <SkillsSettings />}
            {activeSection === 'instructions' && (
              <div className="space-y-6">
                {features?.workbenches === true && <RepositoryInstructionsSection />}
                <InstructionsSettings />
              </div>
            )}
            {activeSection === 'memory' && features?.workbenches === true && (
              <SettingsPage
                title="Memory"
                description="Notes that sessions save as they learn, and notes you add. Every session, task and review reads them."
              >
                <MemorySection />
              </SettingsPage>
            )}
            {activeSection === 'account' && <AccountSettings />}
            {activeSection === 'notifications' && <NotificationsSettings />}
            {activeSection === 'billing' && <BillingSettings />}
            {activeSection === 'teams' && (features?.spaces === true ? <TeamsSettings /> : <TeamSettings />)}
            {activeSection === 'appearance' && <AppearanceSettings />}
            {activeSection === 'developer' && <DeveloperSettings />}
            {activeSection === 'codeReview' && <CodeReviewSettingsCard />}
            {activeSection === 'mcp' && <MCPServerSettings />}
            {activeSection === 'apiTokens' && <ApiTokensSettings />}
            {activeSection === 'about' && <AboutSettings />}
          </div>
        </ScrollArea>
      </div>
    </div>
  );
}

function WorkspaceSettings() {
  const {
    workspaces,
    currentWorkspaceId,
    setCreateWorkspaceOpen,
    setCurrentWorkspace,
    repositories: watchedRepos,
    setRepositories,
  } = useWorkspaceStore();
  const { refreshWorkspaces } = useWorkspaceActions();
  const setSettingsSection = useWorkspaceStore((s) => s.setSettingsSection);
  const currentWorkspace = workspaces.find((w) => w.id === currentWorkspaceId);

  // Editable name, re-seeded whenever the active workspace changes.
  const [name, setName] = useState('');
  const [savingMeta, setSavingMeta] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [selectedRepoId, setSelectedRepoId] = useState<string | null>(null);
  const [instructionIds, setInstructionIds] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (!currentWorkspaceId) return;
    let active = true;
    void api.repositories.instructions.list(currentWorkspaceId).then((list) => {
      if (active) setInstructionIds(new Set(list.map((item) => item.repositoryId)));
    }).catch(() => undefined);
    return () => { active = false; };
  }, [currentWorkspaceId]);

  useEffect(() => {
    setName(currentWorkspace?.name ?? '');
    setConfirmDelete(false);
  }, [currentWorkspaceId, currentWorkspace?.name]);

  const metaDirty = !!currentWorkspace && name.trim() !== currentWorkspace.name;
  const isOnlyWorkspace = workspaces.length <= 1;

  async function handleSaveMeta() {
    if (!currentWorkspaceId || !name.trim() || !metaDirty) return;
    setSavingMeta(true);
    try {
      await api.workspaces.update(currentWorkspaceId, {
        name: name.trim(),
      });
      await refreshWorkspaces();
    } finally {
      setSavingMeta(false);
    }
  }

  async function handleDelete() {
    if (!currentWorkspaceId || isOnlyWorkspace) return;
    setDeleting(true);
    try {
      await api.workspaces.delete(currentWorkspaceId);
      // Switch to another workspace before the list refreshes so the UI never
      // sits on a deleted id.
      const next = workspaces.find((w) => w.id !== currentWorkspaceId);
      setCurrentWorkspace(next?.id ?? null);
      await refreshWorkspaces();
      // Closed only once the delete has actually happened. It used to close in
      // `finally`, so a failed delete dropped the dialog and left the workspace
      // there with nothing said about why.
      setConfirmDelete(false);
    } finally {
      setDeleting(false);
    }
  }

  // ---------- Logo ----------
  const fileRef = useRef<HTMLInputElement>(null);
  const [savingLogo, setSavingLogo] = useState(false);
  const [logoError, setLogoError] = useState<string | null>(null);

  async function saveLogo(logo: WorkspaceLogoData) {
    if (!currentWorkspaceId) return;
    setSavingLogo(true);
    setLogoError(null);
    try {
      await api.workspaces.update(currentWorkspaceId, { logo });
      await refreshWorkspaces();
    } catch (err) {
      setLogoError(err instanceof Error ? err.message : 'Could not update logo');
    } finally {
      setSavingLogo(false);
    }
  }

  async function handleUploadLogo(file: File) {
    setLogoError(null);
    try {
      const dataUrl = await downscaleImage(file, 256);
      if (dataUrl.length > 512 * 1024) {
        setLogoError('That image is too detailed — try a smaller or simpler one.');
        return;
      }
      await saveLogo({ kind: 'image', dataUrl });
    } catch {
      setLogoError('Could not read that image.');
    }
  }

  // Repository state. The watched-repo list lives in the shared workspace
  // store (not local state) so adds/removes here propagate immediately to
  // every other repo dropdown in the app — GitHub panel, task composer —
  // instead of going stale until the next app refresh.
  // The full set of repos the user can watch (own + every org's),
  // hydrated from a localStorage cache and refreshed on demand.
  const [availableRepos, setAvailableRepos] = useState<GitHubRepo[]>([]);
  const [reposFetchedAt, setReposFetchedAt] = useState<number | null>(null);
  const [reposLoading, setReposLoading] = useState(false);
  const [githubConnected, setGithubConnected] = useState(false);
  const [loadingRepos, setLoadingRepos] = useState(false);
  const [showRepoSelector, setShowRepoSelector] = useState(false);
  const [repoSearch, setRepoSearch] = useState('');
  const [addRepoError, setAddRepoError] = useState<string | null>(null);
  // App-installation coverage for the watched repos' orgs.
  const {
    installations,
    checked: installsChecked,
    loading: installsLoading,
    refresh: refreshInstalls,
  } = useGithubInstallations(currentWorkspaceId, githubConnected);

  // Fetch the full repo set from GitHub (user + all orgs) and cache it.
  // This is the expensive call, so it only runs on a cache miss/stale or
  // an explicit refresh — never on every picker open.
  const repoLoadRun = useRef(0);
  const refreshRepos = useCallback(async () => {
    if (!currentWorkspaceId) return;
    // A newer load or a workspace change stops this one.
    const run = ++repoLoadRun.current;
    const cancelled = () => repoLoadRun.current !== run;
    setReposLoading(true);
    try {
      // Show each page as it arrives. A large org can take many pages.
      const repos = await loadAllRepos(currentWorkspaceId, {
        isCancelled: cancelled,
        onProgress: (partial) => setAvailableRepos((prev) => mergeRepos(prev, partial)),
      });
      if (cancelled()) return;
      const now = Date.now();
      setAvailableRepos(repos);
      setReposFetchedAt(now);
      writeRepoCache(currentWorkspaceId, repos, now);
    } catch (_e) {
      // Keep whatever the cache gave us.
    } finally {
      if (!cancelled()) setReposLoading(false);
    }
  }, [currentWorkspaceId]);
  useEffect(() => () => {
    repoLoadRun.current++;
  }, [currentWorkspaceId]);

  // Load watched repos + GitHub status. Repos hydrate from the
  // localStorage cache for instant render; a stale/empty cache triggers
  // a background refresh.
  const loadRepos = useCallback(async () => {
    if (!currentWorkspaceId) return;

    try {
      const watched = await api.repositories.list(currentWorkspaceId);
      setRepositories(watched);
    } catch (_e) {
      // Ignore errors
    }

    try {
      const status = await api.github.getStatus(currentWorkspaceId);
      setGithubConnected(status.connected);
      if (!status.connected) return;

      const cached = readRepoCache(currentWorkspaceId);
      setAvailableRepos(cached?.repos ?? []);
      setReposFetchedAt(cached?.fetchedAt ?? null);
      if (!cached || Date.now() - cached.fetchedAt > REPO_CACHE_TTL_MS) {
        void refreshRepos();
      }
    } catch (_e) {
      setGithubConnected(false);
    }
  }, [currentWorkspaceId, refreshRepos, setRepositories]);

  useEffect(() => {
    loadRepos();
  }, [loadRepos]);

  // Takes owner/name rather than a picker entry, so a repo the user does not
  // belong to (an open-source repo they contribute to) can be added by name.
  const handleAddRepo = async (owner: string, repoName: string) => {
    if (!currentWorkspaceId) return;
    setLoadingRepos(true);
    setAddRepoError(null);
    try {
      const watched = await api.repositories.add(currentWorkspaceId, owner, repoName);
      setRepositories([...watchedRepos, watched]);
      void refreshWorkspaces();
      setShowRepoSelector(false);
      setRepoSearch('');
    } catch (err) {
      setAddRepoError(err instanceof Error ? err.message : `Could not add ${owner}/${repoName}`);
    } finally {
      setLoadingRepos(false);
    }
  };

  const handleRemoveRepo = async (repoId: string) => {
    setLoadingRepos(true);
    try {
      await api.repositories.remove(repoId);
      setRepositories(watchedRepos.filter((r) => r.id !== repoId));
      setSelectedRepoId(null);
      void refreshWorkspaces();
    } finally {
      setLoadingRepos(false);
    }
  };

  const handleForcePoll = async () => {
    setLoadingRepos(true);
    try {
      await api.repositories.forcePoll();
    } finally {
      setLoadingRepos(false);
    }
  };

  // Candidate repos (all accessible), minus already-watched, sorted
  // alphabetically so owners cluster and the list is browsable without
  // searching. Capped only to keep the DOM bounded on huge accounts.
  const matchedRepos = availableRepos
    .filter((repo) => !watchedRepos.some((w) => w.fullName === repo.full_name))
    .filter((repo) =>
      repoSearch
        ? repo.full_name.toLowerCase().includes(repoSearch.toLowerCase())
        : true
    )
    .sort((a, b) =>
      a.full_name.toLowerCase().localeCompare(b.full_name.toLowerCase())
    );
  // A typed `owner/name` or URL that the picker does not list yet: the user's
  // repo list only covers their own account and orgs.
  const typedRepo = parseRepoInput(repoSearch);
  const typedRepoAddable =
    typedRepo !== null &&
    !watchedRepos.some((w) => w.fullName.toLowerCase() === `${typedRepo.owner}/${typedRepo.repo}`.toLowerCase()) &&
    !matchedRepos.some((r) => r.full_name.toLowerCase() === `${typedRepo.owner}/${typedRepo.repo}`.toLowerCase());
  const REPO_LIST_CAP = 500;
  const filteredRepos = matchedRepos.slice(0, REPO_LIST_CAP);
  const reposTruncated = matchedRepos.length > REPO_LIST_CAP;

  return (
    <div className="space-y-6">
      <div>
        <h3 className="text-lg font-medium mb-1">Workspace Settings</h3>
        <p className="text-sm text-muted-foreground">
          Configure your current workspace
        </p>
      </div>

      {currentWorkspace ? (
        <>
          <Card className="p-4 space-y-4">
            <div>
              <label className="text-sm font-medium">Workspace Name</label>
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="mt-1"
                disabled={savingMeta}
              />
            </div>

            <div className="flex justify-end">
              <Button
                size="sm"
                onClick={handleSaveMeta}
                disabled={!metaDirty || !name.trim() || savingMeta}
              >
                {savingMeta ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Save changes'}
              </Button>
            </div>
          </Card>

          <Card className="p-4">
            <h4 className="font-medium mb-3">Logo</h4>
            <div className="flex items-center gap-4">
              <WorkspaceLogo
                logo={currentWorkspace.logo}
                fallbackSeed={currentWorkspace.id}
                size={64}
              />
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void saveLogo({ kind: 'identicon', seed: crypto.randomUUID() })}
                  disabled={savingLogo}
                  title="Generate a new identicon"
                >
                  <Shuffle className="w-4 h-4 mr-1" />
                  Shuffle
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => fileRef.current?.click()}
                  disabled={savingLogo}
                >
                  <Upload className="w-4 h-4 mr-1" />
                  Upload image
                </Button>
                {savingLogo && <Loader2 className="w-4 h-4 animate-spin text-muted-foreground" />}
                <input
                  ref={fileRef}
                  type="file"
                  accept="image/*"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) void handleUploadLogo(file);
                    e.target.value = ''; // allow re-picking the same file
                  }}
                />
              </div>
            </div>
            <p className="text-xs text-muted-foreground mt-2">
              Uploads are downscaled to 256px. Shuffle to go back to a generated logo.
            </p>
            {logoError && <p className="text-xs text-destructive mt-1">{logoError}</p>}
          </Card>

          <Card className="p-4">
            <div className="flex items-center justify-between mb-3">
              <h4 className="font-medium">Watched Repositories</h4>
              <Button
                variant="ghost"
                size="sm"
                onClick={handleForcePoll}
                disabled={loadingRepos || watchedRepos.length === 0}
                title="Check for updates now"
              >
                <RefreshCw className={cn('w-4 h-4', loadingRepos && 'animate-spin')} />
              </Button>
            </div>
            <p className="text-sm text-muted-foreground mb-3">
              Track PRs, reviews, and CI status for these repositories
            </p>

            {watchedRepos.length === 0 ? (
              <p className="text-sm text-muted-foreground py-2">
                No repositories being watched.
              </p>
            ) : (
              <div className="mb-3 overflow-hidden rounded-md border">
                {watchedRepos.map((repo) => (
                  <WebRepoRow key={repo.id} repo={repo} open={selectedRepoId === repo.id} onToggle={() => setSelectedRepoId(selectedRepoId === repo.id ? null : repo.id)} disabled={loadingRepos} hasInstructions={instructionIds.has(repo.id)} onInstructions={() => setSettingsSection('instructions')} onRemove={() => void handleRemoveRepo(repo.id)} />
                ))}
              </div>
            )}

            {githubConnected && (
              <div className="mb-3">
                <GithubInstallStatus
                  workspaceId={currentWorkspaceId ?? ''}
                  installations={installations}
                  checked={installsChecked}
                  loading={installsLoading}
                  watchedOwners={watchedRepos.map((r) => r.owner)}
                  onRefresh={refreshInstalls}
                />
              </div>
            )}

            {showRepoSelector ? (
              <div className="space-y-2">
                <div className="flex items-center gap-2">
                  <Input
                    placeholder="Search your repositories, or type owner/name…"
                    value={repoSearch}
                    onChange={(e) => {
                      setRepoSearch(e.target.value);
                      setAddRepoError(null);
                    }}
                    autoFocus
                  />
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={refreshRepos}
                    disabled={reposLoading}
                    title="Re-fetch your repos + all your orgs' repos from GitHub"
                  >
                    <RefreshCw className={cn('w-4 h-4', reposLoading && 'animate-spin')} />
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">
                  Your repos + every org you belong to. For any other repo, type its
                  owner/name or paste its URL.{' '}
                  {reposLoading
                    ? reposFetchedAt
                      ? 'Refreshing…'
                      : availableRepos.length > 0
                        ? `Loading more… ${availableRepos.length} found so far.`
                        : ''
                    : reposFetchedAt
                      ? `Updated ${formatAge(reposFetchedAt)}.`
                      : ''}
                </p>

                {typedRepo && typedRepoAddable && (
                  <button
                    data-attr="settings-add-repo-by-name"
                    className="w-full flex items-center gap-2 rounded-md border p-2 hover:bg-secondary text-left text-sm"
                    onClick={() => void handleAddRepo(typedRepo.owner, typedRepo.repo)}
                    disabled={loadingRepos}
                  >
                    <Plus className="w-4 h-4 text-muted-foreground" />
                    <span>
                      Add <span className="font-medium">{typedRepo.owner}/{typedRepo.repo}</span>
                    </span>
                    {installsChecked && !isOwnerCovered(typedRepo.owner, installations) && (
                      <Badge
                        variant="outline"
                        className="ml-auto text-xs"
                        title={`The Talyn GitHub App isn't installed on @${typedRepo.owner}. A public repo there is polled every few minutes instead of updated live.`}
                      >
                        Polled
                      </Badge>
                    )}
                  </button>
                )}
                {addRepoError && <p className="text-sm text-destructive">{addRepoError}</p>}

                {reposLoading && availableRepos.length === 0 ? (
                  <p className="text-sm text-muted-foreground p-2 flex items-center gap-2">
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    Loading repositories…
                  </p>
                ) : filteredRepos.length > 0 ? (
                  <div className="border rounded-md max-h-48 overflow-y-auto">
                    {filteredRepos.map((repo) => (
                      <button
                        key={repo.id}
                        className="w-full flex items-center gap-2 p-2 hover:bg-secondary text-left text-sm"
                        onClick={() => void handleAddRepo(repo.owner.login, repo.name)}
                        disabled={loadingRepos}
                      >
                        <Github className="w-4 h-4 text-muted-foreground" />
                        <span>{repo.full_name}</span>
                        <span className="ml-auto flex items-center gap-1">
                          {installsChecked && !isOwnerCovered(repo.owner.login, installations) && (
                            <Badge
                              variant="outline"
                              className="text-xs"
                              title={`The Talyn GitHub App isn't installed on @${repo.owner.login}. Talyn polls this repo every few minutes instead of getting live updates.`}
                            >
                              App not installed
                            </Badge>
                          )}
                          {repo.private && (
                            <Badge variant="outline" className="text-xs">Private</Badge>
                          )}
                        </span>
                      </button>
                    ))}
                  </div>
                ) : typedRepoAddable ? null : (
                  <p className="text-sm text-muted-foreground p-2">
                    {repoSearch
                      ? reposLoading
                        ? 'No matching repositories yet. Still loading…'
                        : 'No matching repositories. Try Refresh, or type owner/name to add any repo.'
                      : 'No repositories found. Try Refresh.'}
                  </p>
                )}
                {reposTruncated && (
                  <p className="text-xs text-muted-foreground">
                    Showing first {REPO_LIST_CAP} of {matchedRepos.length}. Type to narrow.
                  </p>
                )}
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setShowRepoSelector(false);
                    setRepoSearch('');
                    setAddRepoError(null);
                  }}
                >
                  Cancel
                </Button>
              </div>
            ) : (
              <Button
                variant="outline"
                size="sm"
                onClick={() => setShowRepoSelector(true)}
                disabled={!githubConnected}
              >
                <Plus className="w-4 h-4 mr-1" />
                Add Repository
              </Button>
            )}

            {!githubConnected && (
              <p className="text-xs text-muted-foreground mt-2">
                Connect GitHub in Integrations to add repositories
              </p>
            )}
          </Card>

          <AutoKeepMergeableDefaultToggle />
<RespondToHumanCommentsToggle />

          <Card className="p-4 border-destructive/30">
            <h4 className="font-medium mb-1">Delete workspace</h4>
            <p className="text-sm text-muted-foreground mb-3">
              Permanently removes this workspace and its watched repos, tasks, and
              integration credentials. This cannot be undone.
            </p>
              <Button
                variant="outline"
                size="sm"
                className="text-destructive hover:text-destructive"
                onClick={() => setConfirmDelete(true)}
                disabled={isOnlyWorkspace}
                title={
                  isOnlyWorkspace
                    ? 'You need at least one workspace'
                    : 'Delete this workspace'
                }
              >
                <Trash2 className="w-4 h-4 mr-1" />
                Delete workspace
              </Button>

            <ConfirmDialog
              open={confirmDelete}
              title={`Delete "${currentWorkspace.name}"?`}
              description={
                <>
                  This permanently removes the workspace and its watched repos, tasks and
                  integration credentials. It cannot be undone.
                </>
              }
              confirmLabel="Delete workspace"
              busy={deleting}
              onConfirm={() => void handleDelete()}
              onCancel={() => setConfirmDelete(false)}
            />
          </Card>
        </>
      ) : (
        <Card className="p-6 text-center">
          <FolderKanban className="w-10 h-10 mx-auto text-muted-foreground/50 mb-3" />
          <h4 className="font-medium mb-1">No Workspace Selected</h4>
          <p className="text-sm text-muted-foreground mb-4">
            Create or select a workspace to configure settings
          </p>
          <Button onClick={() => setCreateWorkspaceOpen(true)}>
            <Plus className="w-4 h-4 mr-1" />
            Create Workspace
          </Button>
        </Card>
      )}
    </div>
  );
}

/** The GitHub App card: connect, disconnect and the installations list. Shown on the GitHub integration page. */
export function GithubConnectionCard() {
  // GitHub status + user are preloaded into the store at startup
  // (useSystemStatus) and kept fresh there on window focus, so this panel
  // renders the connection state instantly instead of fetching on open. We
  // still kick a non-blocking refresh on mount to catch anything that changed
  // since the last focus; render never waits on it.
  const currentWorkspaceId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const githubStatus = useWorkspaceStore((s) => s.githubStatus);
  const githubUser = useWorkspaceStore((s) => s.githubUser);
  const setGitHubStatus = useWorkspaceStore((s) => s.setGitHubStatus);
  const setGitHubUser = useWorkspaceStore((s) => s.setGitHubUser);
  const {
    installations,
    checked: installsChecked,
    loading: installsLoading,
    refresh: refreshInstalls,
  } = useGithubInstallations(currentWorkspaceId, Boolean(githubStatus?.connected));
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refreshGitHubStatus = useCallback(async () => {
    if (!currentWorkspaceId) return;
    try {
      const status = await api.github.getStatus(currentWorkspaceId);
      setGitHubStatus(status);
      if (status.connected) {
        try {
          setGitHubUser(await api.github.getUser(currentWorkspaceId));
        } catch (_e) {
          // User fetch failed, but the connection might still be valid.
        }
      } else {
        setGitHubUser(null);
      }
    } catch (_e) {
      // Fetch failure ≠ "OAuth unconfigured" — claiming configured:false here
      // painted a misleading global banner whenever the request failed for
      // unrelated reasons (e.g. a stale workspace id 404ing). Status unknown.
      setGitHubStatus(null);
    }
  }, [currentWorkspaceId, setGitHubStatus, setGitHubUser]);

  useEffect(() => {
    void refreshGitHubStatus();
  }, [refreshGitHubStatus]);

  // Start the GitHub App install flow. The stateful install URL must be opened
  // in the real browser (it's a multi-step GitHub install + authorize page);
  // GitHub redirects back through /github/app/callback, which records the
  // installation + user token. Connection status refreshes on window focus.
  const handleGitHubAppConnect = async () => {
    if (!currentWorkspaceId) return;

    setIsLoading(true);
    setError(null);

    try {
      // Shared helper — separate tab, so this panel stays mounted and its
      // focus-based status re-check still fires. See lib/githubInstall.
      await openGithubAppFlow(currentWorkspaceId, 'connect');
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Failed to start GitHub App install');
    } finally {
      setIsLoading(false);
    }
  };

  const handleGitHubDisconnect = async () => {
    if (!currentWorkspaceId) return;

    setIsLoading(true);
    try {
      await api.github.disconnect(currentWorkspaceId);
      // Surface the change immediately across the banner + this panel.
      setGitHubStatus({ configured: true, connected: false });
      setGitHubUser(null);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Failed to disconnect');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="space-y-4">
      {error && (
        <div className="p-3 rounded-md bg-red-500/10 border border-red-500/20 text-red-400 text-sm flex items-center gap-2">
          <AlertCircle className="w-4 h-4" />
          {error}
        </div>
      )}

      <div className="space-y-4">
        {/* GitHub Integration */}
        <Card className="p-4">
          <div className="flex items-start gap-4">
            <div className={cn(
              'w-10 h-10 rounded-lg flex items-center justify-center flex-shrink-0',
              githubStatus?.connected ? 'bg-green-500/10' : 'bg-secondary'
            )}>
              <Github className={cn('w-5 h-5', githubStatus?.connected && 'text-green-500')} />
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2">
                <h4 className="font-medium">GitHub</h4>
                {githubStatus?.configured === false && (
                  <Badge variant="secondary">Not Configured</Badge>
                )}
                {githubStatus?.connected && (
                  <Badge variant="default" className="bg-green-600">
                    <Check className="w-3 h-3 mr-1" />
                    Connected
                  </Badge>
                )}
              </div>
              <p className="text-sm text-muted-foreground mt-1">
                {githubStatus?.connected && githubUser ? (
                  <>Connected as <strong>@{githubUser.login}</strong></>
                ) : githubStatus?.configured ? (
                  'Connect to GitHub to track PRs, issues, and CI status'
                ) : (
                  githubStatus?.message || 'Set up the GitHub App (GITHUB_APP_ID / GITHUB_APP_PRIVATE_KEY)'
                )}
              </p>
            </div>
            {githubStatus?.connected ? (
              // Connecting GitHub installs the App, so a connected workspace
              // always has webhooks — no separate "enable" step.
              <Button
                variant="outline"
                onClick={handleGitHubDisconnect}
                disabled={isLoading}
              >
                {isLoading ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <>
                    <Unlink className="w-4 h-4 mr-1" />
                    Disconnect
                  </>
                )}
              </Button>
            ) : (
              // The GitHub App (webhooks + realtime) is the only connect path —
              // a "connected" workspace always has webhooks.
              <Button
                onClick={handleGitHubAppConnect}
                disabled={isLoading || !githubStatus?.configured || !currentWorkspaceId}
              >
                {isLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Connect GitHub'}
              </Button>
            )}
          </div>

          {githubStatus?.connected && currentWorkspaceId && (
            <div className="mt-4 border-t pt-4">
              <GithubInstallStatus
                workspaceId={currentWorkspaceId}
                installations={installations}
                checked={installsChecked}
                loading={installsLoading}
                onRefresh={refreshInstalls}
                showAddAccount
              />
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}

/** Settings → Integrations: the cloud agents Talyn Fleet runs. */
function IntegrationsSettings() {
  return (
    <div className="space-y-6">
      <h3 className="text-lg font-medium">Agents</h3>

      {/* Cloud providers — the vendors that run the agent loop and open PRs. */}
      <div className="space-y-3">
        <div>
          <h4 className="text-sm font-semibold">Cloud agents</h4>
          <p className="text-sm text-muted-foreground">
            Connect your Claude or Codex subscription for Talyn Fleet, then choose which provider
            new tasks use by default.
          </p>
        </div>

        <SelfHostedFleetCard />

        <CloudProviderDefaultSelector />
        <AgentModelDefaults />
        <SettingsSectionCard title="Fleet switching">
          <FleetAgentOrder />
        </SettingsSectionCard>
      </div>
    </div>
  );
}

/**
 * Native <select> with room to breathe, and with exactly ONE chevron.
 *
 * `bg-none` is load-bearing. `@tailwindcss/forms` styles every `select` in the
 * BASE layer, and part of that is its own chevron drawn as a background-image
 * — so `appearance-none` strips the platform arrow and the plugin immediately
 * paints a replacement, which our icon then lands on top of as a second one.
 * `appearance: none` does not remove a background-image; only `bg-none` does.
 *
 * Ours is the one worth keeping: it follows `text-muted-foreground` into dark
 * mode, while the plugin's is a hardcoded gray-500 data URI. The explicit
 * right padding then reserves the space it sits in rather than leaving it to
 * luck.
 */
function SettingsSelect({
  className,
  ...props
}: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <div className={cn('relative shrink-0', className)}>
      <select
        {...props}
        className="w-full appearance-none bg-none rounded-md border bg-background py-1.5 pl-3 pr-8 text-sm disabled:opacity-60"
      />
      <ChevronDown className="pointer-events-none absolute right-2 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
    </div>
  );
}

/**
 * Which model a cloud provider's tasks run on. Shown only while that provider
 * is connected. Persists to the given `workspace.settings` key; editable
 * without re-entering credentials — switching just makes the next run use the
 * new model.
 */
function WorkspaceModelSelector({
  providerType,
  title,
  description,
  models,
  defaultId,
  settingKey,
}: {
  providerType: 'posthog_code' | 'selfhosted';
  title: string;
  description: string;
  models: ReadonlyArray<{ id: string; label: string }>;
  defaultId: string;
  settingKey: 'posthogCodeModel' | 'fleetModel';
}) {
  const currentWorkspaceId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const setWorkspaces = useWorkspaceStore((s) => s.setWorkspaces);
  const cloudProviders = useWorkspaceStore((s) => s.cloudProviders);
  const [saving, setSaving] = useState(false);

  const connected = (cloudProviders ?? []).some(
    (p) => p.type === providerType && p.connected,
  );
  if (!connected) return null;

  const workspace = workspaces.find((w) => w.id === currentWorkspaceId);
  const current = workspace?.settings?.[settingKey] ?? defaultId;

  const onChange = async (value: string) => {
    if (!currentWorkspaceId) return;
    setSaving(true);
    try {
      // Writing the fleet model also files it under its VENDOR, so the choice
      // survives switching the default agent away and back — and so the
      // per-task "run this on Codex" menu has something to read. `fleetModel`
      // alone holds one model, and there are two agents.
      const settings = {
        [settingKey]: value,
        ...(settingKey === 'fleetModel' && isStoredFleetModelId(value)
          ? {
              fleetModels: {
                ...(workspace?.settings?.fleetModels ?? {}),
                [fleetAgentForModel(value)]: value,
              },
            }
          : {}),
      } as Workspace['settings'];
      await api.workspaces.update(currentWorkspaceId, { settings });
      setWorkspaces(
        workspaces.map((w) =>
          w.id === currentWorkspaceId
            ? { ...w, settings: { ...w.settings, ...settings } as Workspace['settings'] }
            : w,
        ),
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex items-center gap-4">
      <div className="flex-1 min-w-0">
        <h4 className="text-sm font-medium">{title}</h4>
        <p className="text-sm text-muted-foreground mt-0.5">{description}</p>
      </div>
      <SettingsSelect
        value={current}
        disabled={saving}
        onChange={(e) => onChange(e.target.value)}
      >
        {models.map((m) => (
          <option key={m.id} value={m.id}>
            {m.label}
          </option>
        ))}
      </SettingsSelect>
    </div>
  );
}

/**
 * The two provider connect cards (PostHog Code + Claude Code), shared by the
 * Settings → Integrations section and the "connect an agent" modal so both
 * render the identical connect/verify flow from a single definition.
 */
export function ProviderConnectCards() {
  return (
    <>
      {/* Talyn Fleet FIRST, and the order is the recommendation.
          
          It runs on the user's own Claude or Codex subscription, which is what
          most people arriving here already pay for; PostHog Code needs a
          PostHog account and bills metered credits, so it is the right default
          for roughly one company. Leading with it was a hangover from the days
          when it was the only provider.

          Rendered ONLY when the backend listed the fleet for this workspace:
          /cloud-providers filters it out for anyone outside the "talyn-fleet"
          flag audience, so showing the card unconditionally would offer a form
          whose save 403s. Since the fleet's release that audience is everyone,
          but the gate stays — it is the kill switch. */}
      <SelfHostedFleetCard />

      {/* PostHog Code (cloud tasks) */}
      <PostHogCodeCard />
    </>
  );
}

/**
 * The Talyn Fleet card — one provider, TWO independently connectable agents.
 *
 * Bespoke, like `PostHogCodeCard`. There used to be a generic descriptor-driven
 * `CloudProviderCard` and both of these outgrew it — one field list behind one
 * Connect/Disconnect pair cannot express two credentials that are connected,
 * rotated and dropped independently, and squeezing the fleet into it would mean
 * disconnecting Claude to reconnect Codex. With no descriptor-driven card left,
 * the generic one was deleted rather than kept as a template for a provider
 * that may never need it.
 *
 * Gated on the provider appearing in the workspace's provider list rather than
 * rendered unconditionally. The fleet runs on hardware we own and the backend
 * only offers it to allow-listed workspaces; a card that appeared for everyone
 * would be a form that always 403s on save, which reads as a broken integration
 * rather than one you do not have.
 *
 * Absence is not "still loading" — `cloudProviders === null` is. Both mean
 * "render nothing", but conflating them is how a card flashes in and out on
 * every settings visit.
 */
/** The workspace's fleet accounts, polled every minute while the page is visible. */
function useFleetAccounts(offered: boolean) {
  const currentWorkspaceId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const setCloudProviders = useWorkspaceStore((s) => s.setCloudProviders);
  const [fleetAccounts, setFleetAccounts] = useState<FleetAccountsResponse | null>(null);
  const [accountsError, setAccountsError] = useState<'unsupported' | 'failed' | null>(null);
  const workspaceIdRef = useRef(currentWorkspaceId);
  workspaceIdRef.current = currentWorkspaceId;

  const refreshAccounts = useCallback(async () => {
    if (!currentWorkspaceId) return;
    setAccountsError(null);
    try {
      const result = await api.cloudProviders.fleetAccounts.list(currentWorkspaceId);
      if (workspaceIdRef.current === currentWorkspaceId) setFleetAccounts(result);
    } catch (error) {
      if (workspaceIdRef.current === currentWorkspaceId) {
        setAccountsError(error instanceof ApiError && error.status === 404 ? 'unsupported' : 'failed');
      }
    }
  }, [currentWorkspaceId]);

  useEffect(() => {
    setFleetAccounts(null);
    setAccountsError(null);
    if (!offered || !currentWorkspaceId) return;
    void refreshAccounts();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refreshAccounts();
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [offered, currentWorkspaceId, refreshAccounts]);

  const onChanged = useCallback(async () => {
    await refreshAccounts();
    if (!currentWorkspaceId) return;
    try { setCloudProviders(await api.cloudProviders.list(currentWorkspaceId)); } catch { /* Keep the account list. */ }
  }, [refreshAccounts, currentWorkspaceId, setCloudProviders]);
  return { currentWorkspaceId, fleetAccounts, accountsError, refreshAccounts, onChanged };
}

/** One fleet agent's accounts, for a surface that shows a single agent (onboarding). */
export function FleetAgentAccounts({ agent, startWithKey = false }: { agent: 'claude' | 'codex'; startWithKey?: boolean }) {
  const cloudProviders = useWorkspaceStore((s) => s.cloudProviders);
  const entry = (cloudProviders ?? []).find((p) => p.type === 'selfhosted');
  const { currentWorkspaceId, fleetAccounts, accountsError, refreshAccounts, onChanged } = useFleetAccounts(cloudProviderOffered(cloudProviders, 'selfhosted'));
  if (accountsError === 'unsupported') {
    return <FleetAgentRow agent={agent} connected={(entry?.connectedAgents ?? []).includes(agent)} needsReauth={(entry?.reauthAgents ?? []).includes(agent)} />;
  }
  if (accountsError === 'failed') {
    return <div className="flex items-center gap-2 text-xs text-muted-foreground">Could not load accounts.<Button size="sm" variant="ghost" onClick={() => void refreshAccounts()}>Retry</Button></div>;
  }
  if (!currentWorkspaceId || !fleetAccounts) {
    return <div role="status" aria-label={`Loading ${agent} accounts`} className="h-4 w-32 animate-pulse rounded bg-muted" />;
  }
  return <FleetAccountsList
    agent={agent}
    workspaceId={currentWorkspaceId}
    accounts={fleetAccounts.accounts.filter((account) => account.agent === agent)}
    activeId={fleetAccounts.active[agent]}
    switchAtPercent={fleetAccounts.switchAtPercent}
    claudePending={fleetAccounts.claudePending ?? null}
    codexPending={fleetAccounts.codexDevicePending ?? null}
    onChanged={onChanged}
    startWithKey={startWithKey}
  />;
}

function SelfHostedFleetCard() {
  const antigravity = useWorkspaceStore((s) => s.features?.antigravity === true);
  const cloudProviders = useWorkspaceStore((s) => s.cloudProviders);
  const entry = (cloudProviders ?? []).find((p) => p.type === 'selfhosted');
  const offered = cloudProviderOffered(cloudProviders, 'selfhosted');
  const { currentWorkspaceId, fleetAccounts, accountsError, refreshAccounts, onChanged } = useFleetAccounts(offered);

  if (!offered) return null;

  const agents = entry?.connectedAgents ?? [];
  const reauth = entry?.reauthAgents ?? [];
  const connected = agents.length > 0;

  return (
    <Card className="p-4">
      <div className="flex items-start gap-4">
        <div
          className={cn(
            'w-10 h-10 rounded-lg flex items-center justify-center flex-shrink-0',
            connected ? 'bg-green-500/10' : 'bg-secondary'
          )}
        >
          <Server className={cn('w-5 h-5', connected && 'text-green-500')} />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <h4 className="font-medium">Talyn Fleet</h4>
            {connected ? (
              <Badge variant="default" className="bg-green-600">
                <Check className="w-3 h-3 mr-1" />
                Connected
              </Badge>
            ) : (
              <Badge variant="secondary">Not Connected</Badge>
            )}
          </div>
          <p className="text-sm text-muted-foreground mt-1">
            {connected
              ? 'Cloud tasks run in microVMs on Talyn’s hardware, on your own agent subscription, and open PRs via this workspace’s GitHub connection.'
              : 'Run tasks on Talyn’s own Firecracker fleet, on your own Claude or Codex subscription. Each task gets its own microVM; your credentials are injected host-side and never enter the VM.'}
          </p>
        </div>
      </div>

      <div className="mt-4 space-y-3 border-t pt-4">
        {accountsError === 'unsupported' && <p className="text-xs text-muted-foreground">Accounts need a newer backend.</p>}
        {accountsError === 'failed' && <div className="flex items-center gap-2 text-xs text-muted-foreground">Could not load accounts.<Button size="sm" variant="ghost" onClick={() => void refreshAccounts()}>Retry</Button></div>}
        {(accountsError === 'unsupported' || (!accountsError && fleetAccounts)) && (['claude', 'codex'] as const).map((agent) =>
          accountsError === 'unsupported' ? <FleetAgentRow key={agent} agent={agent} connected={agents.includes(agent)} needsReauth={reauth.includes(agent)} />
            : currentWorkspaceId && fleetAccounts && <FleetAccountsList
              key={agent}
              agent={agent}
              workspaceId={currentWorkspaceId}
              accounts={fleetAccounts.accounts.filter((account) => account.agent === agent)}
              activeId={fleetAccounts.active[agent]}
              switchAtPercent={fleetAccounts.switchAtPercent}
              claudePending={fleetAccounts.claudePending ?? null}
              codexPending={fleetAccounts.codexDevicePending ?? null}
              onChanged={onChanged}
            />
        )}
        {antigravity && currentWorkspaceId && fleetAccounts && <FleetAccountsList agent="antigravity" workspaceId={currentWorkspaceId}
          accounts={fleetAccounts.accounts.filter((a) => a.agent === 'antigravity')} activeId={fleetAccounts.active.antigravity}
          switchAtPercent={fleetAccounts.switchAtPercent} onChanged={refreshAccounts} />}
        {!accountsError && !fleetAccounts && (['claude', 'codex'] as const).map((agent) => <div key={agent} role="status" aria-label={`Loading ${agent} accounts`} className="flex items-center gap-2 py-1.5 animate-pulse"><div className="h-4 w-4 rounded bg-muted" /><div className="h-3 w-16 rounded bg-muted" /><div className="h-3 w-24 rounded bg-muted" /></div>)}
      </div>

    </Card>
  );
}

/**
 * One agent inside the fleet card: connect it, reconnect it, or drop it.
 *
 * Every save goes through the SAME provider route as before
 * (`PUT /cloud-providers/selfhosted/config`) — the backend merges the one
 * vendor named in the body and leaves the other alone, which is what makes
 * these two rows independent without a second endpoint.
 */
export function FleetAgentRow({
  agent,
  connected,
  needsReauth,
}: {
  agent: 'claude' | 'codex';
  connected: boolean;
  needsReauth: boolean;
}) {
  const currentWorkspaceId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const setCloudProviders = useWorkspaceStore((s) => s.setCloudProviders);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [claudeToken, setClaudeToken] = useState('');
  const [awaitingClaudeCode, setAwaitingClaudeCode] = useState(false);
  const [claudeCode, setClaudeCode] = useState('');
  // Set only when the browser blocked the sign-in tab, so the user can open it by hand.
  const [blockedClaudeUrl, setBlockedClaudeUrl] = useState<string | null>(null);
  const [pasted, setPasted] = useState('');
  const funnel = useSignInAbandon();

  const label = agent === 'claude' ? 'Claude subscription' : 'Codex (ChatGPT) subscription';

  const reportFailure = useCallback(
    (stage: 'start' | 'finish' | 'save' | 'parse', message: string, code: string | null = null) => {
      funnel.end();
      trackEvent('cloud_provider_connect_failed', {
        provider: 'selfhosted',
        agent,
        stage,
        error: message.slice(0, 200),
        error_code: code,
      });
    },
    [agent, funnel]
  );

  /**
   * Refresh from the server rather than patching the store optimistically.
   *
   * The card renders off `connectedAgents`, which only the backend can compute
   * — it reads which credential fields the integration row actually holds. A
   * local guess would show "Connected" for a save that was refused.
   */
  const refresh = useCallback(async () => {
    if (!currentWorkspaceId) return;
    try {
      setCloudProviders(await api.cloudProviders.list(currentWorkspaceId));
    } catch {
      // Leave the last-known list in place; the next focus refresh retries.
    }
  }, [currentWorkspaceId, setCloudProviders]);

  const save = useCallback(
    async (config: Record<string, string>) => {
      if (!currentWorkspaceId) return;
      setBusy(true);
      setError(null);
      try {
        await api.cloudProviders.saveConfig('selfhosted', currentWorkspaceId, config);
        funnel.end();
        trackEvent('cloud_provider_connected', { provider: 'selfhosted', agent });
        setClaudeToken('');
        setPasted('');
        setEditing(false);
        await refresh();
      } catch (e) {
        const message = e instanceof Error ? e.message : 'Failed to save credentials';
        setError(message);
        if (!config.clearClaude && !config.clearCodex) reportFailure('save', message, errorCode(e));
      } finally {
        setBusy(false);
      }
    },
    [agent, currentWorkspaceId, refresh, reportFailure, funnel]
  );

  const disconnect = useCallback(async () => {
    // A per-VENDOR disconnect, not the provider-level DELETE — that one drops
    // the whole integration row and would take the other agent with it.
    await save(agent === 'claude' ? { clearClaude: 'true' } : { clearCodex: 'true' });
  }, [agent, save]);

  /**
   * The paste path, and the ONLY path on the web app.
   *
   * `codex login` writes `~/.codex/auth.json`; its `tokens` object carries the
   * pair. Accepting the whole JSON blob rather than two separate fields is
   * deliberate — it is one copy instead of two, and two fields are two chances
   * to swap them.
   */
  const savePasted = useCallback(async () => {
    trackEvent('cloud_provider_signin_started', { provider: 'selfhosted', agent: 'codex', method: 'codex_paste' });
    funnel.begin('codex', 'codex_paste');
    const fail = (message: string) => {
      setError(message);
      reportFailure('parse', message);
    };
    let parsed: { tokens?: { access_token?: string; refresh_token?: string; account_id?: string } };
    try {
      parsed = JSON.parse(pasted);
    } catch {
      fail('That is not valid JSON. Paste the whole contents of ~/.codex/auth.json.');
      return;
    }
    const tokens = parsed?.tokens ?? (parsed as unknown as { access_token?: string; refresh_token?: string; account_id?: string } | null);
    if (!tokens?.access_token || !tokens.refresh_token) {
      fail('That JSON has no access_token / refresh_token pair. Run `codex login` first.');
      return;
    }
    await save({
      codexAccessToken: tokens.access_token,
      codexRefreshToken: tokens.refresh_token,
      ...(tokens.account_id ? { codexAccountId: tokens.account_id } : {}),
    });
  }, [pasted, save, reportFailure, funnel]);

  /**
   * Claude sign-in: open Anthropic's page, take the code back.
   *
   * Two steps with a browser trip between them, and it is the SAME code on the
   * desktop and the web. Codex needs `window.electron` because OpenAI redirects
   * to a loopback only the desktop can listen on; Anthropic redirects to a page
   * it hosts that shows a code, so there is nothing to listen for.
   */
  const startClaudeSignIn = useCallback(async () => {
    if (!currentWorkspaceId) return;
    // Reserve the tab before the await. Safari and Firefox block a popup opened after it.
    const browser = prepareSignInWindow();
    trackEvent('cloud_provider_signin_started', { provider: 'selfhosted', agent: 'claude', method: 'claude_oauth' });
    funnel.begin('claude', 'claude_oauth');
    setBusy(true);
    setError(null);
    setBlockedClaudeUrl(null);
    try {
      const { url } = await api.cloudProviders.startClaudeSignIn(currentWorkspaceId);
      const opened = await browser.open(url);
      if (!opened) setBlockedClaudeUrl(url);
      setAwaitingClaudeCode(true);
    } catch (e) {
      browser.close();
      const message = e instanceof Error ? e.message : 'Could not start the Claude sign-in';
      setError(message);
      reportFailure('start', message, errorCode(e));
    } finally {
      setBusy(false);
    }
  }, [currentWorkspaceId, reportFailure, funnel]);

  const finishClaudeSignIn = useCallback(async () => {
    if (!currentWorkspaceId) return;
    setBusy(true);
    setError(null);
    try {
      await api.cloudProviders.completeClaudeSignIn(currentWorkspaceId, claudeCode);
      setAwaitingClaudeCode(false);
      setClaudeCode('');
      setBlockedClaudeUrl(null);
      funnel.end();
      trackEvent('cloud_provider_connected', { provider: 'selfhosted', agent: 'claude' });
      setEditing(false);
      // Re-read rather than guess: the card renders off `connectedAgents`,
      // which only the backend can compute.
      await refresh();
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Could not finish the Claude sign-in';
      setError(message);
      reportFailure('finish', message, errorCode(e));
    } finally {
      setBusy(false);
    }
  }, [currentWorkspaceId, claudeCode, refresh, reportFailure, funnel]);

  const showForm = editing || !connected;

  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          {/* The vendor's own mark, because this row IS the vendor choice.
              "Claude subscription" and "Codex (ChatGPT) subscription" are two
              lines of text a reader has to parse; the marks are the thing they
              recognise without reading. Same logos the task badges use. */}
          <FleetAgentMark agent={agent} className="h-4 w-4 rounded-[3px]" />
          <span className="text-sm font-medium">{label}</span>
          {needsReauth ? (
            <Badge variant="destructive">Reconnect needed</Badge>
          ) : connected ? (
            <Badge variant="secondary">
              <Check className="w-3 h-3 mr-1" />
              Connected
            </Badge>
          ) : null}
        </div>
        {connected && !showForm && (
          <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={() => setEditing(true)} disabled={busy}>
              <Pencil className="w-4 h-4 mr-1" />
              {needsReauth ? 'Reconnect' : 'Edit'}
            </Button>
            <Button variant="outline" size="sm" onClick={disconnect} disabled={busy}>
              {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Unlink className="w-4 h-4" />}
            </Button>
          </div>
        )}
      </div>

      {needsReauth && (
        <p className="mt-1 text-xs text-muted-foreground">
          {agent === 'claude'
            ? 'Anthropic no longer accepts the saved sign-in, so tasks on Claude cannot run. This happens when the sign-in is revoked or expires, or when the account has no Claude subscription. Sign in to Claude again.'
            : 'OpenAI no longer accepts the saved sign-in, so tasks on Codex cannot run. This happens when the sign-in is revoked or expires. Sign in to ChatGPT again.'}
        </p>
      )}

      {showForm && (
        <div className="mt-2 space-y-2">
          {agent === 'claude' ? (
            <>
              {!awaitingClaudeCode ? (
                <>
                  <p className="text-xs text-muted-foreground">
                    Sign in with your Claude account. Talyn opens Anthropic’s own sign-in page in
                    your browser and never sees your password.
                  </p>
                  <Button size="sm" onClick={startClaudeSignIn} disabled={busy}>
                    {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Sign in with Claude'}
                  </Button>
                </>
              ) : (
                <>
                  <p className="text-xs text-muted-foreground">
                    Approve the request in your browser, then paste the code Anthropic shows you.
                  </p>
                  {blockedClaudeUrl && (
                    <p className="text-xs text-muted-foreground">
                      Your browser blocked the sign-in tab.{' '}
                      <a
                        href={blockedClaudeUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-medium text-foreground underline underline-offset-2"
                      >
                        Open the Claude sign-in page
                      </a>
                    </p>
                  )}
                  <Input
                    label="Code from Anthropic"
                    value={claudeCode}
                    onChange={(e) => setClaudeCode(e.target.value)}
                    disabled={busy}
                  />
                  <div className="flex items-center gap-2">
                    <Button
                      size="sm"
                      onClick={finishClaudeSignIn}
                      disabled={busy || !claudeCode.trim()}
                    >
                      {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Finish sign-in'}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        funnel.abandon('back');
                        setAwaitingClaudeCode(false);
                        setBlockedClaudeUrl(null);
                      }}
                      disabled={busy}
                    >
                      Back
                    </Button>
                  </div>
                </>
              )}

              {/* The metered path stays. A workspace billing per token has no
                  subscription to sign in to, so removing this would strand it. */}
              <details className="pt-1">
                <summary className="cursor-pointer text-xs font-medium text-foreground hover:underline">
                  No Claude subscription? Use an Anthropic API key
                </summary>
                <div className="mt-2 space-y-2">
                  <Input
                    label="Anthropic Console API key"
                    type="password"
                    placeholder="sk-ant-api…"
                    value={claudeToken}
                    onChange={(e) => setClaudeToken(e.target.value)}
                    disabled={busy}
                  />
                  <GetKeyLink
                    url={CLAUDE_SETUP_TOKEN_URL}
                    label="Where to find it"
                    note={'billed per token, rather than against a Claude subscription.'}
                  />
                  <Button
                    size="sm"
                    onClick={() => {
                      trackEvent('cloud_provider_signin_started', {
                        provider: 'selfhosted',
                        agent: 'claude',
                        method: 'claude_api_key',
                      });
                      void save({ claudeToken });
                    }}
                    disabled={busy || !claudeToken.trim()}
                  >
                    {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Save & verify'}
                  </Button>
                </div>
              </details>
            </>
          ) : (
            <><div className="space-y-2">
              <p className="text-xs text-muted-foreground">
                Run <code>codex login</code> on your machine, then paste the contents of{' '}
                <code>~/.codex/auth.json</code>. (The desktop app can do this in one click.)
              </p>
              <textarea
                className="w-full h-24 rounded-md border bg-background p-2 font-mono text-xs"
                placeholder='{"tokens": {"access_token": "…", "refresh_token": "…"}}'
                value={pasted}
                onChange={(e) => setPasted(e.target.value)}
                disabled={busy}
              />
              <Button size="sm" onClick={savePasted} disabled={busy || !pasted.trim()}>
                {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Save & verify'}
              </Button>
            </div></>
          )}
          {error && (
            <div className="text-sm text-destructive flex items-start gap-2">
              <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}
          {connected && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                funnel.abandon('cancel');
                setEditing(false);
                setError(null);
              }}
              disabled={busy}
            >
              Cancel
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Lets the workspace pick which cloud provider new tasks dispatch to — Auto
 * (prefer Talyn Fleet, else PostHog Code), a specific connected provider, or "Ask
 * every time" (the desktop shows a per-task picker; backend auto-fixes fall
 * back to Auto). Always shown so the default is discoverable even with one (or
 * zero) providers connected. Persists to `workspace.settings.defaultCloudProvider`.
 */
/**
 * Workspace default: auto-arm "auto-keep mergeable" on every new PR the viewer
 * authored. Persists to `workspace.settings.defaultAutoKeepMergeable`; the
 * backend applies it only to authored PRs on first sighting (never a PR you're
 * only reviewing). Individual PRs stay hand-toggleable in the PR detail sheet.
 *
 * Turning it ON is an Unlimited feature — the backend 402s an OFF→ON change on
 * a free plan and the upgrade modal opens. A workspace that already has it on
 * is grandfathered and can keep it (but not re-enable it after turning it off).
 * The same toggle, more prominently, lives in the My PRs header.
 */
function AutoKeepMergeableDefaultToggle() {
  const currentWorkspaceId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const setWorkspaces = useWorkspaceStore((s) => s.setWorkspaces);
  const [saving, setSaving] = useState(false);

  const workspace = workspaces.find((w) => w.id === currentWorkspaceId);
  const enabled = workspace?.settings?.defaultAutoKeepMergeable === true;

  const onToggle = async (next: boolean) => {
    if (!currentWorkspaceId) return;
    setSaving(true);
    try {
      const settings = { defaultAutoKeepMergeable: next } as Workspace['settings'];
      await api.workspaces.update(currentWorkspaceId, { settings });
      setWorkspaces(
        workspaces.map((w) =>
          w.id === currentWorkspaceId
            ? { ...w, settings: { ...w.settings, ...settings } as Workspace['settings'] }
            : w,
        ),
      );
    } catch (err) {
      // Turning it on needs Unlimited — surface the upgrade flow rather than
      // letting the 402 reject unhandled and leave the checkbox looking stuck.
      if (!maybeHandleBillingLimit(err, 'auto_keep_default_settings')) {
        toast.error(
          'Could not change the auto-keep setting',
          err instanceof Error ? err.message : undefined,
        );
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card className="p-4 space-y-4">
      <label className="flex items-start gap-3 cursor-pointer">
        <input
          type="checkbox"
          checked={enabled}
          disabled={saving || !currentWorkspaceId}
          onChange={(e) => void onToggle(e.target.checked)}
          className="mt-1"
        />
        <div className="flex-1">
          <div className="font-medium text-sm">Auto-keep new PRs mergeable</div>
          <p className="text-xs text-muted-foreground mt-1">
            When a PR you authored first shows up in this workspace, automatically turn on
            “Auto-keep mergeable” — a cloud agent fixes conflicts, CI, and review comments to keep
            it mergeable until it merges. Applies only to PRs you opened, never ones you’re just
            reviewing. You can still toggle any individual PR from its detail panel.
          </p>
        </div>
      </label>
      <AutoKeepMergeableLabelsField />
    </Card>
  );
}

/**
 * Workspace-wide: may a fix run reply to, resolve, or push code for review
 * threads a HUMAN opened?
 *
 * Asked for by reviewers on PostHog/posthog — an agent replying on their review
 * threads is noise on a conversation between people, and resolving one closes a
 * thread its author had not finished with. Bot threads are unaffected either
 * way; they are the ones nobody wants to triage by hand.
 *
 * Absent means on, so existing workspaces keep today's behaviour rather than
 * being silently muted. Applies to every fix run — auto-keep, the merge queue,
 * and the manual "Get PR mergeable" button.
 */
function RespondToHumanCommentsToggle() {
  const currentWorkspaceId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const setWorkspaces = useWorkspaceStore((s) => s.setWorkspaces);
  const [saving, setSaving] = useState(false);

  const workspace = workspaces.find((w) => w.id === currentWorkspaceId);
  const enabled = workspace?.settings?.respondToHumanComments !== false;

  const onToggle = async (next: boolean) => {
    if (!currentWorkspaceId) return;
    setSaving(true);
    try {
      const settings = { respondToHumanComments: next } as Workspace['settings'];
      await api.workspaces.update(currentWorkspaceId, { settings });
      setWorkspaces(
        workspaces.map((w) =>
          w.id === currentWorkspaceId
            ? { ...w, settings: { ...w.settings, ...settings } as Workspace['settings'] }
            : w,
        ),
      );
    } catch (err) {
      toast.error(
        'Could not change the review-comment setting',
        err instanceof Error ? err.message : undefined,
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card className="p-4">
      <label className="flex items-start gap-3 cursor-pointer">
        <input
          type="checkbox"
          checked={enabled}
          disabled={saving || !currentWorkspaceId}
          onChange={(e) => void onToggle(e.target.checked)}
          className="mt-1"
          data-attr="settings-respond-to-human-comments"
        />
        <div className="flex-1">
          <div className="font-medium text-sm">Reply to human review comments</div>
          <p className="text-xs text-muted-foreground mt-1">
            When on, a fix run treats a human reviewer&rsquo;s comments like a bot&rsquo;s: it
            implements them, replies on the thread, and resolves it. Turn it off and human threads
            are left completely alone — read for context, never replied to, resolved, or acted on —
            so the conversation stays between people. Comments from bots and automated reviewers
            are handled either way.
          </p>
        </div>
      </label>
    </Card>
  );
}

/** Persists to `workspace.settings.autoKeepMergeableLabels`; the watcher tick applies them and never removes them. */
export function AutoKeepMergeableLabelsField() {
  const currentWorkspaceId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const setWorkspaces = useWorkspaceStore((s) => s.setWorkspaces);
  const [saving, setSaving] = useState(false);

  const workspace = workspaces.find((w) => w.id === currentWorkspaceId);
  const saved = (workspace?.settings?.autoKeepMergeableLabels ?? []).join(', ');
  const [draft, setDraft] = useState(saved);
  useEffect(() => setDraft(saved), [saved, currentWorkspaceId]);

  const commit = async () => {
    const labels = parseAutoKeepMergeableLabels(draft);
    if (!currentWorkspaceId || labels.join(', ') === saved) {
      setDraft(saved);
      return;
    }
    setSaving(true);
    try {
      const settings = { autoKeepMergeableLabels: labels } as Workspace['settings'];
      await api.workspaces.update(currentWorkspaceId, { settings });
      setWorkspaces(
        workspaces.map((w) =>
          w.id === currentWorkspaceId
            ? { ...w, settings: { ...w.settings, ...settings } as Workspace['settings'] }
            : w,
        ),
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to save labels');
      setDraft(saved);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="border-t border-border pt-4">
      <div className="font-medium text-sm">Label watched PRs</div>
      <p className="text-xs text-muted-foreground mt-1 mb-2">
        Add these GitHub labels to every PR that “Auto-keep mergeable” is watching, so a bot in
        your org that keys off a label (auto-review, stamping) picks them up. Comma-separated.
        Applied within a minute, including to PRs already being watched, and never removed. Leave
        blank to turn off. Needs the GitHub App’s “Issues: Read &amp; write” permission.
      </p>
      <Input
        placeholder="e.g. auto-review, needs-stamp"
        value={draft}
        disabled={saving || !currentWorkspaceId}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => void commit()}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
        }}
        className="max-w-sm"
      />
    </div>
  );
}

/**
 * Which agent new tasks go to by default.
 *
 * # Why the options are AGENTS, not providers
 *
 * "Talyn Fleet" does not say enough. The fleet runs on the workspace's own
 * Claude subscription or its own Codex subscription, and which one is decided
 * by the MODEL — `fleetProviderForModel` reads it, and the fleet builds the
 * microVM's egress route table from that. So a list of providers left the most
 * consequential half of the choice somewhere else entirely (the Model picker on
 * the Talyn Fleet card), where nobody looking at "Default for new tasks" would
 * think to go.
 *
 * The options are therefore one per connected AGENT. Picking one writes both
 * halves: `defaultCloudProvider` and, for a fleet agent, `fleetModel`.
 *
 * # The model is only rewritten when the VENDOR changes
 *
 * A workspace that deliberately pinned Opus 5 must not be moved to Sonnet 5
 * just for re-picking "Claude" here — that is a real cost difference nobody
 * asked for. So the model is left alone when the current one already belongs to
 * the chosen agent, and swapped to that agent's default only when the choice
 * actually crosses vendors.
 */
// Exported for its test, like AutoKeepMergeableLabelsField above.
export function CloudProviderDefaultSelector() {
  const currentWorkspaceId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const setWorkspaces = useWorkspaceStore((s) => s.setWorkspaces);
  // One source of truth — preloaded + kept fresh by useSystemStatus.
  const cloudProviders = useWorkspaceStore((s) => s.cloudProviders);
  const connected = (cloudProviders ?? []).filter((p) => p.connected);
  const [saving, setSaving] = useState(false);
  const retired = useWorkspaceStore((s) => posthogCodeRetired(s.features));
  const autoCopy = retired ? 'Auto prefers Talyn Fleet.' : 'Auto prefers Talyn Fleet, then PostHog Code.';

  const workspace = workspaces.find((w) => w.id === currentWorkspaceId);
  const settings = workspace?.settings;
  const provider = (settings?.defaultCloudProvider as string | undefined) ?? '';
  const fleetModel = settings?.fleetModel;

  // One entry per thing a task can actually be sent to. The fleet contributes
  // one per connected subscription; every other provider contributes itself.
  const options = connected.flatMap((p) => {
    if (p.type !== 'selfhosted') {
      return [{ value: p.type, label: p.displayName }];
    }
    const agents = (p.connectedAgents ?? []) as FleetAgent[];
    return agents.map((agent) => ({
      value: `selfhosted:${agent}`,
      label: `${p.displayName} · ${agent === 'codex' ? 'Codex' : 'Claude'}`,
    }));
  });

  // A fleet default reads back as whichever agent its model belongs to, so the
  // control and the Model picker on the card can never disagree.
  const current =
    provider === 'selfhosted' ? `selfhosted:${fleetAgentForModel(fleetModel)}` : provider;

  const onChange = async (value: string) => {
    if (!currentWorkspaceId) return;
    setSaving(true);
    try {
      const [type, agent] = value.split(':');
      const defaultCloudProvider = type === '' ? undefined : type;

      const patch: Partial<NonNullable<Workspace['settings']>> = { defaultCloudProvider } as never;
      if (agent) {
        // Only when the choice crosses vendors — see the note above on Opus 5.
        const leaving = fleetAgentForModel(fleetModel);
        const keepsVendor = leaving === agent;
        if (!keepsVendor) {
          // Remember the model we are LEAVING before overwriting it, and
          // restore whatever this vendor was last set to. `fleetModel` holds
          // one model for one vendor, so switching used to overwrite the other
          // vendor's choice with the shipped default — flip to Claude and back
          // and your Codex model was silently gone.
          patch.fleetModels = {
            ...(isStoredFleetModelId(fleetModel) ? { [leaving]: fleetModel } : {}),
            ...(settings?.fleetModels ?? {}),
          };
          patch.fleetModel =
            storedFleetModelForAgent(settings, agent as FleetAgent) ??
            defaultFleetModelForAgent(agent as FleetAgent);
        }
      }

      await api.workspaces.update(currentWorkspaceId, {
        settings: patch as Workspace['settings'],
      });
      setWorkspaces(
        workspaces.map((w) =>
          w.id === currentWorkspaceId
            ? { ...w, settings: { ...w.settings, ...patch } as Workspace['settings'] }
            : w
        )
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card className="p-4">
      <div className="flex items-center gap-4">
        <div className="w-10 h-10 rounded-lg flex items-center justify-center bg-secondary shrink-0">
          <Shuffle className="w-5 h-5" />
        </div>
        <div className="flex-1 min-w-0">
          <h4 className="font-medium">Default for new tasks</h4>
          <p className="text-sm text-muted-foreground mt-1">
            Which agent new tasks run on. {autoCopy}
            “Ask every time” shows a picker on the Task button when more than one is connected.
          </p>
        </div>
        <SettingsSelect
          value={current}
          disabled={saving}
          onChange={(e) => onChange(e.target.value)}
        >
          <option value="">Auto</option>
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
          <option value="ask">Ask every time</option>
        </SettingsSelect>
      </div>
    </Card>
  );
}


/**
 * Whether the backend offered this provider to the current workspace.
 *
 * `null` means the list has not loaded, which is NOT the same as "absent" even
 * though both render nothing — conflating them is how a card flashes in and out
 * on every settings visit.
 */
export function cloudProviderOffered(
  cloudProviders: { type: string }[] | null,
  type: string,
): boolean {
  return Boolean(cloudProviders?.some((p) => p.type === type));
}

/**
 * PostHog Code (cloud tasks) credentials, per workspace.
 *
 * Two ways to connect, both first-class:
 *
 * - **OAuth** — offered when the backend has `POSTHOG_OAUTH_*` configured. The
 *   user authorizes Talyn on PostHog and picks the project on PostHog's own
 *   consent screen, so no credential ever passes through this window and the
 *   grant is narrowed to one project + `task:*` and `inbox:*`. It's revocable
 *   from PostHog's Connected Apps screen.
 * - **Personal API key** — now offered ONLY where OAuth is not configured
 *   (self-hosted, local dev), which SETUP §6b documents as the fall-back. It
 *   used to sit one click behind the OAuth button on every deployment; that
 *   made a long-lived credential carrying the user's whole project a one-click
 *   default for anyone who did not know the difference.
 *
 *   An existing key connection is still never broken — the stored key keeps
 *   working, and nothing nags. What changed is that its button now offers the
 *   move to OAuth instead of a key edit, because re-consenting replaces the
 *   credential and re-picks the project, so it does everything Edit did and
 *   ends somewhere better.
 *
 * Either way the credential is write-only — the backend returns neither the key
 * nor a token, so this renders connection state and the project id, nothing more.
 */
export function PostHogCodeCard() {
  // Status is preloaded into the store at startup (useSystemStatus), so the
  // card shows the connection state instantly. Mutations below write the fresh
  // status straight back to the store; the OAuth flow finishes in the system
  // browser instead, which useSystemStatus picks up on window focus.
  const currentWorkspaceId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const status = useWorkspaceStore((s) => s.posthogStatus);
  const setStatus = useWorkspaceStore((s) => s.setPostHogStatus);
  const [editing, setEditing] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [projectId, setProjectId] = useState('');
  const [host, setHost] = useState('https://us.posthog.com');
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const offered = usePostHogCodeOffered();
  const retiring = usePostHogCodeRetiringNotice();

  // Seed the edit-form fields from the preloaded status. Deps are the scalar
  // values, so this won't clobber in-progress edits (status is stable while
  // editing) — it only fires when the preload lands or after a save.
  useEffect(() => {
    if (status?.projectId) setProjectId(status.projectId);
    if (status?.host) setHost(status.host);
  }, [status?.projectId, status?.host]);

  // The backend 302s browser clients back to /settings?posthog=connected|error at
  // the end of the OAuth flow. Success needs nothing (the status re-check on
  // mount/focus renders it), but a FAILURE would otherwise be invisible here —
  // the desktop gets the reason rendered as a page in its browser tab, and this
  // is the only place the web app can show it. Consumed once, then stripped from
  // the URL so a refresh doesn't resurrect a stale failure.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('posthog') !== 'error') return;
    setError(params.get('message') || 'PostHog could not be connected.');
    params.delete('posthog');
    params.delete('message');
    const qs = params.toString();
    window.history.replaceState({}, '', `${window.location.pathname}${qs ? `?${qs}` : ''}`);
  }, []);

  const connected = Boolean(status?.connected);
  const usingOAuth = status?.authMethod === 'oauth';
  const needsReauth = status?.needsReauth === true;
  // Strict `=== true`: a desktop build newer than its backend sees `undefined`
  // here, and offering a flow the backend can't start is worse than not offering
  // it at all.
  const oauthAvailable = status?.oauthAvailable === true;
  // The key form is the default landing state only where OAuth isn't an option.
  const keyFormOpen = editing || (!connected && !oauthAvailable);

  const handleConnectOAuth = async () => {
    if (!currentWorkspaceId) return;
    setIsSaving(true);
    setError(null);
    try {
      const { authorizeUrl } = await api.posthog.startOAuth(currentWorkspaceId, {
        host: host.trim() || undefined,
        // Only a pre-selection on PostHog's consent screen, and only honoured
        // there if the user actually has access to it — useful on a reconnect.
        projectId: status?.projectId,
      });
      trackEvent('cloud_provider_oauth_started', { provider: 'posthog_code' });
      // Navigate THIS tab rather than opening one. `window.open` is only granted
      // while user activation is live and the await above spends it (see
      // lib/openExternal), so a popup here would be blocked. The backend sends
      // browser clients back to /settings?posthog=… at the end of the flow, so
      // the user lands exactly where they started.
      window.location.assign(authorizeUrl);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to start the PostHog connection');
    } finally {
      setIsSaving(false);
    }
  };

  const handleSave = async () => {
    if (!currentWorkspaceId || !apiKey.trim() || !projectId.trim()) return;
    setIsSaving(true);
    setError(null);
    try {
      const s = await api.posthog.saveConfig(currentWorkspaceId, {
        apiKey: apiKey.trim(),
        projectId: projectId.trim(),
        host: host.trim() || undefined,
      });
      trackEvent('cloud_provider_connected', { provider: 'posthog_code' });
      setStatus(s);
      setApiKey('');
      setEditing(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to save credentials');
    } finally {
      setIsSaving(false);
    }
  };

  const handleDisconnect = async () => {
    if (!currentWorkspaceId) return;
    setIsSaving(true);
    try {
      await api.posthog.disconnect(currentWorkspaceId);
      setStatus({ connected: false, oauthAvailable });
      setProjectId('');
      setEditing(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to disconnect');
    } finally {
      setIsSaving(false);
    }
  };

  const description = () => {
    if (needsReauth) {
      return 'PostHog rejected the stored authorization — reconnect to keep cloud tasks running.';
    }
    if (connected) {
      return `Cloud tasks run under project ${status?.projectId} on ${status?.host}${
        usingOAuth ? ', authorized with your PostHog account.' : '.'
      }`;
    }
    return oauthAvailable
      ? 'Connect your PostHog account to run tasks on PostHog Code’s cloud sandbox. Talyn asks only for task access to the one project you pick.'
      : 'Add a personal API key + project id to run tasks on PostHog Code’s cloud sandbox.';
  };

  if (!offered) return null;

  return (
    <Card className="p-4">
      <div className="flex items-start gap-4">
        <div
          className={cn(
            'w-10 h-10 rounded-lg flex items-center justify-center flex-shrink-0',
            connected && !needsReauth ? 'bg-green-500/10' : 'bg-secondary'
          )}
        >
          <BarChart3 className={cn('w-5 h-5', connected && !needsReauth && 'text-green-500')} />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <h4 className="font-medium">PostHog Code</h4>
            {needsReauth ? (
              <Badge variant="destructive">Reconnect needed</Badge>
            ) : connected ? (
              <Badge variant="default" className="bg-green-600">
                <Check className="w-3 h-3 mr-1" />
                Connected
              </Badge>
            ) : (
              <Badge variant="secondary">Not Connected</Badge>
            )}
          </div>
          <p className="text-sm text-muted-foreground mt-1">{description()}</p>
          {retiring && <PostHogCodeRetiredNotice className="mt-2" />}

          {/* Not connected, OAuth on the table: it is the ONLY path offered.
              The key form used to sit one click away here. It is gone wherever
              OAuth works, because a personal API key is a long-lived credential
              with the user's whole project behind it, pasted through this
              window, while the OAuth grant is narrowed to one project and
              `task:*` (PostHog Code) plus `inbox:*` (PostHog Inbox rules) and is revocable from PostHog's own
              Connected Apps screen. Offering both made the weaker one a
              one-click default for anyone who did not know the difference.
              A deployment with no POSTHOG_OAUTH_* configured still gets the key
              form below — see `keyFormOpen`. */}
          {!connected && oauthAvailable && !keyFormOpen && (
            <div className="mt-3 space-y-3">
              <Input
                label="PostHog host"
                placeholder="https://us.posthog.com"
                value={host}
                onChange={(e) => setHost(e.target.value)}
                disabled={isSaving}
              />
              {error && (
                <div className="text-sm text-destructive flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
                  <span>{error}</span>
                </div>
              )}
              <div className="flex items-center gap-2">
                <Button size="sm" onClick={handleConnectOAuth} disabled={isSaving || !currentWorkspaceId}>
                  {isSaving ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Connect with PostHog'}
                </Button>
              </div>
            </div>
          )}

          {keyFormOpen && (
            <div className="mt-3 space-y-3">
              <Input
                label="Personal API key"
                type="password"
                placeholder="phx_..."
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                disabled={isSaving}
              />
              <GetKeyLink url={POSTHOG_API_KEYS_URL} note={POSTHOG_KEY_SCOPE_NOTE} />
              <div className="grid grid-cols-2 gap-3">
                <Input
                  label="Project (team) id"
                  placeholder="e.g. 2"
                  value={projectId}
                  onChange={(e) => setProjectId(e.target.value)}
                  disabled={isSaving}
                />
                <Input
                  label="Host"
                  placeholder="https://us.posthog.com"
                  value={host}
                  onChange={(e) => setHost(e.target.value)}
                  disabled={isSaving}
                />
              </div>
              {error && (
                <div className="text-sm text-destructive flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
                  <span>{error}</span>
                </div>
              )}
              <div className="flex gap-2">
                <Button
                  size="sm"
                  onClick={handleSave}
                  disabled={isSaving || !apiKey.trim() || !projectId.trim() || !currentWorkspaceId}
                >
                  {isSaving ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Save & verify'}
                </Button>
                {/* Offered, never pushed: an existing key install works fine and
                    nothing here suggests it's deprecated. */}
                {oauthAvailable && (
                  <Button size="sm" variant="ghost" onClick={handleConnectOAuth} disabled={isSaving}>
                    Connect with PostHog instead
                  </Button>
                )}
                {(connected || oauthAvailable) && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setEditing(false);
                      setApiKey('');
                      setError(null);
                    }}
                    disabled={isSaving}
                  >
                    Cancel
                  </Button>
                )}
              </div>
            </div>
          )}
        </div>

        {connected && !keyFormOpen && (
          <div className="flex gap-2">
            {usingOAuth ? (
              // No key to rotate on an OAuth connection — re-consenting is the
              // equivalent, and it's also how you move the workspace to a
              // different PostHog project.
              <Button
                variant={needsReauth ? 'default' : 'outline'}
                size="sm"
                onClick={handleConnectOAuth}
                disabled={isSaving}
              >
                <RefreshCw className="w-4 h-4 mr-1" />
                Reconnect
              </Button>
            ) : oauthAvailable ? (
              // A working key connection, on a deployment where OAuth exists.
              // Offered the move rather than a key edit: re-consenting replaces
              // the credential AND re-picks the project, so this does everything
              // Edit did and ends with the narrower grant. Nothing is forced —
              // the stored key keeps working until this is pressed, because
              // breaking a connected workspace to tidy up its auth method is
              // not a trade anybody asked for.
              <Button variant="outline" size="sm" onClick={handleConnectOAuth} disabled={isSaving}>
                <RefreshCw className="w-4 h-4 mr-1" />
                Switch to PostHog sign-in
              </Button>
            ) : (
              <Button variant="outline" size="sm" onClick={() => setEditing(true)} disabled={isSaving}>
                <Pencil className="w-4 h-4 mr-1" />
                Edit
              </Button>
            )}
            <Button variant="outline" size="sm" onClick={handleDisconnect} disabled={isSaving}>
              {isSaving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Unlink className="w-4 h-4" />}
            </Button>
          </div>
        )}
      </div>

      {/* Per-provider model choice lives with its provider, mirroring the
          card's connected extras. */}
      {connected && (
        <div className="mt-4 border-t pt-4">
          <WorkspaceModelSelector
            providerType="posthog_code"
            title="Model"
            description="Which model PostHog Code runs use. Opus 5 is the most capable model; Fable 5 is the newest."
            models={POSTHOG_CODE_MODELS}
            defaultId={DEFAULT_POSTHOG_CODE_MODEL_ID}
            settingKey="posthogCodeModel"
          />
        </div>
      )}
    </Card>
  );
}

function AppearanceSettings() {
  const { theme, setTheme } = useWorkspaceStore();

  const themeOptions: { value: Theme; label: string; icon: typeof Sun; description: string }[] = [
    {
      value: 'light',
      label: 'Light',
      icon: Sun,
      description: 'A clean, bright interface for well-lit environments',
    },
    {
      value: 'dark',
      label: 'Dark',
      icon: Moon,
      description: 'Easy on the eyes in low-light conditions',
    },
    {
      value: 'system',
      label: 'System',
      icon: Monitor,
      description: 'Automatically matches your operating system theme',
    },
  ];

  return (
    <div className="space-y-6">
      <div>
        <h3 className="text-lg font-medium mb-1">Appearance</h3>
        <p className="text-sm text-muted-foreground">
          Customize the look and feel of Talyn
        </p>
      </div>

      <Card className="p-4">
        <h4 className="font-medium mb-3">Theme</h4>
        <div className="grid grid-cols-3 gap-3">
          {themeOptions.map((option) => (
            <button
              key={option.value}
              onClick={() => setTheme(option.value)}
              className={cn(
                'flex flex-col items-center gap-2 p-4 rounded-lg border-2 transition-colors',
                theme === option.value
                  ? 'border-primary bg-primary/5'
                  : 'border-transparent bg-secondary hover:bg-secondary/80'
              )}
            >
              <div
                className={cn(
                  'w-10 h-10 rounded-lg flex items-center justify-center',
                  theme === option.value ? 'bg-primary text-primary-foreground' : 'bg-muted'
                )}
              >
                <option.icon className="w-5 h-5" />
              </div>
              <span className="font-medium text-sm">{option.label}</span>
            </button>
          ))}
        </div>
        <p className="text-sm text-muted-foreground mt-4">
          {themeOptions.find((o) => o.value === theme)?.description}
        </p>
      </Card>

      <Card className="p-4">
        <h4 className="font-medium mb-1">Zoom</h4>
        <p className="text-sm text-muted-foreground">
          Use your browser's zoom to make everything bigger or smaller, the session
          transcript included: {formatKeys('mod+=')} zooms in, {formatKeys('mod+-')} zooms
          out and {formatKeys('mod+0')} resets. Your browser remembers the size for Talyn.
        </p>
      </Card>
    </div>
  );
}

function DeveloperSettings() {
  // The account wipe is a dev-workflow tool (reset to a first-run state);
  // production users should never see a one-click "delete everything".
  const isDevBuild = useIsDevBuild();
  const [wipeArmed, setWipeArmed] = useState(false);
  const [wiping, setWiping] = useState(false);

  async function handleWipe() {
    setWiping(true);
    try {
      await api.users.wipeMe();
    } catch {
      // The wipe severs our own auth mid-flight, so a late failure here is
      // expected — proceed with the local reset regardless.
    }
    try {
      localStorage.clear();
    } catch {
      // Privacy mode — nothing persisted to clear anyway.
    }
    if (isSupabaseConfigured()) {
      setLogoutReason('account_wiped');
      await getSupabase().auth.signOut({ scope: 'local' });
    }
    window.location.reload();
  }

  return (
    <div className="space-y-6">
      <div>
        <h3 className="text-lg font-medium mb-1">Developer</h3>
        <p className="text-sm text-muted-foreground">
          This build, and your account's GitHub rate limits, agents and recent activity
        </p>
      </div>

      <BuildInfo />

      <DeveloperInternals />

      {isDevBuild && (
      <Card className="p-4 border-destructive/50">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <h4 className="font-medium flex items-center gap-2 text-destructive">
              <Trash2 className="w-4 h-4" />
              Wipe account &amp; start fresh
            </h4>
            <p className="text-sm text-muted-foreground mt-1">
              Deletes your user profile, every workspace it owns (integrations,
              watched repos, PRs, tasks), and this app's local storage, then
              signs you out. The next sign-in runs onboarding from scratch.
            </p>
          </div>
          {wipeArmed ? (
            <div className="flex shrink-0 items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setWipeArmed(false)}
                disabled={wiping}
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                size="sm"
                onClick={handleWipe}
                disabled={wiping}
              >
                {wiping ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  'Yes, wipe everything'
                )}
              </Button>
            </div>
          ) : (
            <Button
              variant="destructive"
              size="sm"
              className="shrink-0"
              onClick={() => setWipeArmed(true)}
            >
              Wipe…
            </Button>
          )}
        </div>
      </Card>
      )}
    </div>
  );
}

/**
 * MCP server settings — mint a long-lived personal token and copy the one-line
 * `claude mcp add` command that points a Claude client at the hosted endpoint.
 * The token authenticates the backend's `/api/v1/mcp` endpoint; it's shown in
 * full exactly once at creation, then only its prefix is ever displayed.
 */
function MCPServerSettings() {
  const endpoint = getMcpEndpoint();
  const [tokens, setTokens] = useState<McpToken[] | null>(null);
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The full plaintext token + command, held only until the user dismisses it
  // (we can never retrieve the secret again).
  const [freshToken, setFreshToken] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      setTokens(await api.mcpTokens.list());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load tokens');
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const installCommand = (token: string) =>
    `claude mcp add --transport http talyn ${endpoint} --header "Authorization: Bearer ${token}"`;

  // The secret never renders in full — head + tail is enough to recognise it;
  // the Copy buttons carry the real value.
  const maskToken = (token: string) =>
    `${token.slice(0, 14)}${'•'.repeat(12)}${token.slice(-4)}`;

  const copy = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(`${label} copied`);
    } catch {
      toast.error('Could not copy to clipboard');
    }
  };

  const handleCreate = async () => {
    setCreating(true);
    setError(null);
    try {
      const res = await api.mcpTokens.create(name.trim() ? { name: name.trim() } : {});
      setFreshToken(res.token);
      setName('');
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to create token');
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async (id: string) => {
    try {
      await api.mcpTokens.revoke(id);
      await reload();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to revoke token');
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h3 className="text-lg font-semibold mb-1">Talyn MCP server</h3>
        <p className="text-sm text-muted-foreground">
          Drive Talyn from a Claude client (Claude Code or Claude Desktop). Generate a
          personal token, then run the command below to connect.
        </p>
      </div>

      <Card className="p-4 space-y-3">
        <div className="flex items-center gap-2">
          <Plug className="w-4 h-4" />
          <span className="font-medium">Endpoint</span>
        </div>
        <div className="flex items-center gap-2">
          <code className="flex-1 text-xs bg-muted rounded px-2 py-1.5 truncate">{endpoint}</code>
          <Button size="sm" variant="outline" onClick={() => void copy(endpoint, 'Endpoint')}>
            <Copy className="w-3.5 h-3.5" />
          </Button>
        </div>
      </Card>

      {/* Generate */}
      <Card className="p-4 space-y-3">
        <div className="flex items-center gap-2">
          <KeyRound className="w-4 h-4" />
          <span className="font-medium">Generate a token</span>
        </div>
        <p className="text-xs text-muted-foreground">
          Tokens are long-lived (90 days) and tied to your account. The full token is shown
          once — copy it now. You can revoke it any time below.
        </p>
        <div className="flex items-center gap-2">
          <Input
            placeholder="Optional label (e.g. Laptop)"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="flex-1"
          />
          <Button size="sm" onClick={() => void handleCreate()} disabled={creating}>
            {creating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4 mr-1" />}
            Generate
          </Button>
        </div>
        {error && (
          <p className="text-xs text-destructive flex items-center gap-1">
            <AlertCircle className="w-3.5 h-3.5" /> {error}
          </p>
        )}

        {freshToken && (
          <div className="space-y-3 rounded-md border border-primary/40 bg-primary/5 p-3">
            <p className="text-xs font-medium flex items-center gap-1">
              <Check className="w-3.5 h-3.5 text-green-600" /> Token created — copy it now, it
              won&apos;t be shown again.
            </p>
            <div>
              <label className="text-xs text-muted-foreground">Token</label>
              <div className="flex items-center gap-2 mt-1">
                {/* Displayed masked (head + tail only) so the secret never sits
                    readable on screen; the Copy button carries the real value. */}
                <code className="flex-1 text-xs bg-muted rounded px-2 py-1.5 truncate">
                  {maskToken(freshToken)}
                </code>
                <Button size="sm" variant="outline" onClick={() => void copy(freshToken, 'Token')}>
                  <Copy className="w-3.5 h-3.5 mr-1" />
                  Copy token
                </Button>
              </div>
            </div>
            <div>
              <label className="text-xs text-muted-foreground">
                Install command (includes the token)
              </label>
              <div className="flex items-start gap-2 mt-1">
                <code className="flex-1 text-xs bg-muted rounded px-2 py-1.5 break-all whitespace-pre-wrap">
                  {installCommand(maskToken(freshToken))}
                </code>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void copy(installCommand(freshToken), 'Command')}
                >
                  <Copy className="w-3.5 h-3.5 mr-1" />
                  Copy command
                </Button>
              </div>
            </div>
            <Button size="sm" variant="ghost" onClick={() => setFreshToken(null)}>
              Done
            </Button>
          </div>
        )}
      </Card>

      {/* Existing tokens */}
      <Card className="p-4 space-y-3">
        <span className="font-medium">Your tokens</span>
        {tokens === null ? (
          <p className="text-xs text-muted-foreground flex items-center gap-1">
            <Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading…
          </p>
        ) : tokens.length === 0 ? (
          <p className="text-xs text-muted-foreground">No tokens yet.</p>
        ) : (
          <div className="divide-y">
            {tokens.map((t) => {
              const fmt = (iso: string) =>
                new Date(iso).toLocaleDateString(undefined, {
                  day: 'numeric',
                  month: 'short',
                  year: 'numeric',
                });
              const expiringSoon =
                t.expiresAt &&
                new Date(t.expiresAt).getTime() - Date.now() < 14 * 86_400_000;
              return (
                <div key={t.id} className="flex items-start gap-3 py-3 first:pt-0 last:pb-0">
                  <div className="flex-1 min-w-0 space-y-1.5">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="font-medium text-sm truncate">{t.name}</span>
                      <code className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                        {t.tokenPrefix}…
                      </code>
                    </div>
                    <div className="grid grid-cols-3 gap-x-6 text-xs">
                      <div>
                        <div className="text-muted-foreground/70">Created</div>
                        <div className="text-muted-foreground">{fmt(t.createdAt)}</div>
                      </div>
                      <div>
                        <div className="text-muted-foreground/70">Last used</div>
                        <div className="text-muted-foreground">
                          {t.lastUsedAt ? fmt(t.lastUsedAt) : 'Never'}
                        </div>
                      </div>
                      <div>
                        <div className="text-muted-foreground/70">Expires</div>
                        <div
                          className={cn(
                            'text-muted-foreground',
                            expiringSoon && 'text-amber-600 dark:text-amber-400'
                          )}
                        >
                          {t.expiresAt ? fmt(t.expiresAt) : 'Never'}
                        </div>
                      </div>
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-destructive hover:text-destructive"
                    title="Revoke this token"
                    onClick={() => void handleRevoke(t.id)}
                  >
                    <Trash2 className="w-4 h-4" />
                  </Button>
                </div>
              );
            })}
          </div>
        )}
      </Card>
    </div>
  );
}

const REPO_URL = 'https://github.com/Gilbert09/talyn';
const SITE_URL = 'https://talyn.dev';

function openRepo() {
  // Direct from a click, so user activation is intact and this isn't blocked.
  void openExternal(REPO_URL);
}

function AboutSettings() {
  const [loadingNotes, setLoadingNotes] = useState(false);
  const openWhatsNew = useWorkspaceStore((s) => s.openWhatsNew);

  // The full changelog, not just what's new since the last visit — this is the
  // "go and look" path, so no `since`. Desktop-only highlights are filtered
  // out: several of them describe the packaged app's updater or its keychain,
  // which mean nothing here.
  const showWhatsNew = async () => {
    setLoadingNotes(true);
    try {
      const entries = await api.releaseNotes.list();
      openWhatsNew(highlightsForSurface(entries, 'web'));
    } catch {
      toast.error("Couldn't load release notes");
    } finally {
      setLoadingNotes(false);
    }
  };

  // The desktop's About section drives electron-updater: current version over
  // IPC, a stable/nightly channel picker, "check for updates", and a
  // restart-to-install button. None of it has a web analogue — the browser app
  // is continuously deployed and a reload IS the update — so it is dropped
  // rather than stubbed, and replaced with the build identifier plus a pointer
  // to the desktop app for the things only it can do.
  return (
    <div className="space-y-6">
      <div>
        <h3 className="text-lg font-medium mb-1">About</h3>
        <p className="text-sm text-muted-foreground">Version information</p>
      </div>

      <Card className="p-4 space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <h4 className="font-medium">Talyn</h4>
            <p className="text-sm text-muted-foreground mt-1">
              Build {APP_VERSION}
            </p>
            <p className="text-sm text-muted-foreground mt-1">
              This is the web app — it updates automatically on every deploy.
              Reload the page to pick up the latest build.
            </p>
          </div>
        </div>

        <div className="border-t border-border pt-4">
          <p className="text-sm font-medium">Desktop app</p>
          <p className="text-sm text-muted-foreground mt-1">
            The desktop app additionally reads skills from{' '}
            <code className="text-xs">~/.claude/skills</code> on your machine
            and keeps your session in the OS keychain.
          </p>
          <button
            type="button"
            onClick={() => openExternal(SITE_URL)}
            className="mt-2 text-sm underline underline-offset-2 hover:no-underline"
          >
            Download for macOS, Windows or Linux
          </button>
        </div>

        <div className="border-t border-border pt-4 flex gap-4">
          <button
            type="button"
            onClick={() => void showWhatsNew()}
            disabled={loadingNotes}
            className="inline-flex items-center gap-1.5 text-sm underline underline-offset-2 hover:no-underline disabled:opacity-60"
          >
            {loadingNotes ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Sparkles className="w-3.5 h-3.5" />
            )}
            What&rsquo;s new
          </button>
          <button
            type="button"
            onClick={openRepo}
            className="text-sm underline underline-offset-2 hover:no-underline"
          >
            Report an issue
          </button>
          <button
            type="button"
            onClick={() => openExternal(SITE_URL)}
            className="text-sm underline underline-offset-2 hover:no-underline"
          >
            talyn.dev
          </button>
        </div>
      </Card>
    </div>
  );
}

function AccountSettings() {
  const { user, signOut } = useAuth();
  const analyticsConfigured = isAnalyticsConfigured();
  // Toggle semantics: checked = sharing enabled = NOT opted out.
  const [shareAnalytics, setShareAnalytics] = useState(!getAnalyticsOptOut());

  const toggleShareAnalytics = (next: boolean) => {
    setAnalyticsOptOut(!next);
    setShareAnalytics(next);
  };

  return (
    <div className="space-y-6">
      <div>
        <h3 className="text-lg font-semibold mb-4">Account</h3>
        <Card className="p-4 space-y-4">
          <div>
            <p className="text-sm text-muted-foreground">Signed in as</p>
            <p className="font-medium">{user?.email ?? '—'}</p>
          </div>
          <Button variant="outline" onClick={signOut} className="gap-2">
            <LogOut className="w-4 h-4" /> Sign out
          </Button>
        </Card>
      </div>

      <div>
        <h3 className="text-lg font-semibold mb-4">Privacy</h3>
        <Card className="p-4">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <h4 className="font-medium">Share usage data &amp; session replays</h4>
              <p className="text-sm text-muted-foreground mt-1">
                Helps us improve Talyn by collecting usage events, errors, and
                session replays of the app UI.
              </p>
              {!analyticsConfigured && (
                <p className="text-xs text-muted-foreground mt-1">
                  Analytics isn&apos;t enabled in this build — nothing is
                  collected either way.
                </p>
              )}
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={shareAnalytics}
              disabled={!analyticsConfigured}
              onClick={() => toggleShareAnalytics(!shareAnalytics)}
              className={cn(
                'relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors',
                shareAnalytics && analyticsConfigured ? 'bg-primary' : 'bg-muted',
                !analyticsConfigured && 'opacity-50 cursor-not-allowed'
              )}
            >
              <span
                className={cn(
                  'inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform',
                  shareAnalytics && analyticsConfigured
                    ? 'translate-x-5'
                    : 'translate-x-0.5'
                )}
              />
            </button>
          </div>
        </Card>
      </div>
    </div>
  );
}
