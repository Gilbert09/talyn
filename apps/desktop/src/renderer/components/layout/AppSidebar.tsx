import { useEffect, type ReactNode } from 'react';
import { INTEGRATION_CATALOG, integrationsOffered, splitViewOffered, workbenchesOffered } from '@talyn/shared';
import {
  ArrowLeft,
  ArrowRight,
  BarChart3,
  ChevronLeft,
  ChevronRight,
  Columns2,
  FolderPlus,
  Eye,
  GitMerge,
  GitPullRequest,
  History,
  Plus,
  Search,
  Settings,
  Workflow,
} from 'lucide-react';
import { cn, isMacDesktop } from '../../lib/utils';
import { INTEGRATION_LOGOS } from '../../assets/integrations/IntegrationLogos';
import { formatKeys } from '../../lib/shortcuts';
import { PR_PAGE_TABS } from '../../lib/routeLabels';
import { useWorkspaceStore } from '../../stores/workspace';
import { useSidebarWidth } from '../../lib/sidebarWidth';
import { useNavigationStore } from '../../stores/navigation';
import { usePrBadgeCounts } from '../../hooks/usePrBadgeCounts';
import { useAuth } from '../auth/AuthProvider';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../ui/tooltip';
import { useWorkspaceWorkbenches } from '../workbench/workbenchSelectors';
import { openNewWorkbench } from '../workbench/new/openNewWorkbench';
import { NotificationSilenceButton } from './NotificationSilenceButton';
import { WorkspaceSwitcher } from './WorkspaceSwitcher';
import { SidebarWorkbenchList } from './SidebarWorkbenchList';
import { SidebarThreadList } from './SidebarThreadList';
import { SidebarSlackPending } from './SidebarSlackPending';
import { PersonalNeedsYou } from './SidebarNeedsYou';
import { UpdateNotice } from './UpdateNotice';
import { SidebarAccountStatus } from './UsageGauge';
import { UserChip } from './UserChip';
import { SpaceSidebar } from './SpaceSidebar';
import { useActiveSpace } from '../../lib/spaces';
import { useSpacesStore } from '../../stores/spaces';
import { useSplitViewStore } from '../../stores/splitView';

/**
 * The app's left column, top to bottom: the macOS drag strip, the workspace,
 * Search and New workbench, the threads, the workbenches by repository,
 * then the PR area and Integrations, then the footer. 240px by
 * default and resizable on its right edge, or an icon rail when collapsed
 * (⌘B). Both are remembered.
 */
export function AppSidebar() {
  const collapsed = useWorkspaceStore((s) => s.sidebarCollapsed);
  const { width, dragging, handleProps } = useSidebarWidth();
  const toggleSidebar = useWorkspaceStore((s) => s.toggleSidebar);
  const features = useWorkspaceStore((s) => s.features);
  const openSettings = useWorkspaceStore((s) => s.openSettings);
  const route = useNavigationStore((s) => s.route);
  const navigate = useNavigationStore((s) => s.navigate);
  const setPaletteOpen = useNavigationStore((s) => s.setPaletteOpen);
  const setAddRepositoryOpen = useNavigationStore((s) => s.setAddRepositoryOpen);
  const workbenches = useWorkspaceWorkbenches();
  const { user } = useAuth();
  const space = useActiveSpace();
  useEffect(() => {
    useSpacesStore.getState().setSelfUserId(user?.id ?? null);
  }, [user?.id]);

  const offered = workbenchesOffered(features);
  const splitOffered = splitViewOffered(features);
  const splitPanes = useSplitViewStore((s) => s.panes.length);
  const prCounts = usePrBadgeCounts();

  const newWorkbench = () => openNewWorkbench();

  return (
    <TooltipProvider delayDuration={400}>
      <aside
        data-attr="app-sidebar"
        className={cn(
          'relative flex h-full shrink-0 flex-col border-r bg-card text-[13px]',
          !dragging && 'transition-[width] duration-150',
          collapsed && 'w-14'
        )}
        style={collapsed ? undefined : { width }}
      >
        {!collapsed && (
          <div
            {...handleProps}
            data-attr="sidebar-resize-handle"
            className={cn(
              'app-region-no-drag absolute inset-y-0 -right-1 z-20 w-2 cursor-col-resize focus-visible:outline-none',
              'after:absolute after:inset-y-0 after:left-1/2 after:w-px after:-translate-x-1/2 after:transition-colors',
              dragging ? 'after:bg-primary' : 'hover:after:bg-primary/60 focus-visible:after:bg-primary'
            )}
          />
        )}
        {/* macOS frameless window: the inset traffic lights sit over this strip, which is also the drag handle. */}
        <div className={cn('flex h-7 shrink-0 items-center justify-end gap-0.5 px-1.5', isMacDesktop && 'app-region-drag')}>
          {!collapsed && <HistoryButtons showHistory={offered} />}
        </div>

        <div className="px-2 pb-1 pt-1.5">
          <WorkspaceSwitcher collapsed={collapsed} />
        </div>

        {/* Stacked: side by side, two labels and two shortcuts do not fit in 240px. */}
        <div className="flex flex-col gap-0.5 px-1.5 pb-2">
          {offered && (
            <SidebarItem
              icon={Plus}
              label="New session"
              keys="mod+n"
              collapsed={collapsed}
              active={route.view === 'home'}
              onClick={newWorkbench}
              dataAttr="sidebar-new-workbench"
            />
          )}
          <SidebarItem
            icon={Search}
            label="Search"
            keys="mod+k"
            collapsed={collapsed}
            onClick={() => setPaletteOpen(true)}
            dataAttr="sidebar-search"
          />
          {splitOffered && (
            <SidebarItem
              icon={Columns2}
              label="Split view"
              badge={splitPanes || undefined}
              collapsed={collapsed}
              active={route.view === 'split'}
              onClick={() => navigate({ view: 'split' })}
              dataAttr="sidebar-split-view"
            />
          )}
        </div>

        <nav className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-1.5" aria-label="Sessions">
          {offered && !collapsed && space && <SpaceSidebar active={space} />}
          {offered && !collapsed && !space && <PersonalNeedsYou workbenches={workbenches} />}
          {offered && !collapsed && !space && <SidebarSlackPending />}
          {offered && !collapsed && !space && <SidebarThreadList workbenches={workbenches} />}
          {offered && !collapsed && !space && <SidebarWorkbenchList workbenches={workbenches} />}
          {/* Fades the last rows, so the list reads as one that scrolls on under the pages below. */}
          <div aria-hidden className="pointer-events-none sticky bottom-0 -mx-1.5 h-5 bg-gradient-to-t from-card to-transparent" />
        </nav>

        {collapsed && (
          <div className="space-y-0.5 border-t px-1.5 py-1.5">
            {offered && (
              <SidebarItem
                icon={History}
                label="History"
                collapsed
                active={route.view === 'history'}
                onClick={() => navigate({ view: 'history' })}
                dataAttr="sidebar-history"
              />
            )}
            {!space && (
              <SidebarItem
                icon={FolderPlus}
                label="Add repository"
                collapsed
                onClick={() => setAddRepositoryOpen(true)}
                dataAttr="sidebar-add-repository"
              />
            )}
          </div>
        )}

        {/* Its own shade, so the app pages read apart from the session list above. Personal only. */}
        {!space && <div className="space-y-0.5 border-t bg-muted/60 px-1.5 py-2" data-attr="sidebar-app-nav">
          <SidebarItem
            icon={GitPullRequest}
            label="Pull requests"
            badge={prCounts.my_prs}
            collapsed={collapsed}
            active={route.view === 'prs' && PR_PAGE_TABS.includes(route.tab)}
            onClick={() => {
              if (route.view !== 'prs' || !PR_PAGE_TABS.includes(route.tab)) navigate({ view: 'prs', tab: 'my_prs' });
            }}
            dataAttr="nav-pull-requests"
          />
          <SidebarItem
            icon={Eye}
            label="Review requests"
            badge={prCounts.reviews}
            collapsed={collapsed}
            active={route.view === 'prs' && route.tab === 'reviews'}
            onClick={() => navigate({ view: 'prs', tab: 'reviews' })}
            dataAttr="nav-review-requests"
          />
          <SidebarItem
            icon={GitMerge}
            label="Merge queue"
            badge={prCounts.merge_queue}
            collapsed={collapsed}
            active={route.view === 'prs' && route.tab === 'merge_queue'}
            onClick={() => navigate({ view: 'prs', tab: 'merge_queue' })}
            dataAttr="nav-merge-queue"
          />
          <SidebarItem
            icon={Workflow}
            label="Integrations"
            trailing={<IntegrationLogoStrip features={features} />}
            collapsed={collapsed}
            active={route.view === 'integrations'}
            onClick={() => {
              if (route.view !== 'integrations') navigate({ view: 'integrations' });
            }}
            dataAttr="nav-integrations"
          />
          <SidebarItem
            icon={BarChart3}
            label="Insights"
            collapsed={collapsed}
            active={route.view === 'insights'}
            onClick={() => navigate({ view: 'insights' })}
            dataAttr="nav-insights"
          />
        </div>}

        <div className="border-t p-2">
          <UpdateNotice collapsed={collapsed} />
          <SidebarAccountStatus collapsed={collapsed} />
          <div className={cn('flex items-center gap-1', collapsed && 'flex-col')}>
            <IconButton
              label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              keys="mod+b"
              onClick={toggleSidebar}
            >
              {collapsed ? <ChevronRight className="h-4 w-4" /> : <ChevronLeft className="h-4 w-4" />}
            </IconButton>
            {user && <UserChip user={user} collapsed={collapsed} onClick={() => openSettings('account')} />}
            {!collapsed && (
              <IconButton
                label="Settings"
                keys="mod+,"
                active={route.view === 'settings'}
                onClick={() => openSettings()}
              >
                <Settings className="h-4 w-4" />
              </IconButton>
            )}
          </div>
        </div>
      </aside>
    </TooltipProvider>
  );
}

function SidebarItem({
  icon: Icon,
  label,
  keys,
  badge,
  active,
  collapsed,
  onClick,
  className,
  dataAttr,
  trailing,
}: {
  icon: typeof Search;
  label: string;
  keys?: string;
  badge?: number;
  /** Drawn after the label when expanded and there is no badge or shortcut. The label then keeps its full width. */
  trailing?: ReactNode;
  active?: boolean;
  collapsed: boolean;
  onClick: () => void;
  className?: string;
  dataAttr?: string;
}) {
  const button = (
    <button
      type="button"
      onClick={onClick}
      data-attr={dataAttr}
      aria-label={collapsed ? label : undefined}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'app-region-no-drag flex h-7 items-center gap-2 rounded-md px-2 text-left transition-colors',
        active ? 'bg-secondary text-foreground' : 'text-foreground/80 hover:bg-accent hover:text-foreground',
        collapsed ? 'w-full justify-center px-0' : 'w-full',
        className
      )}
    >
      <Icon className="h-4 w-4 shrink-0" />
      {!collapsed && (
        <>
          <span className={cn('min-w-0 truncate', trailing ? 'shrink-0' : 'flex-1')}>{label}</span>
          {badge !== undefined && badge > 0 && (
            <span
              data-attr={dataAttr ? `${dataAttr}-badge` : undefined}
              className="min-w-[1.5rem] shrink-0 rounded-full bg-foreground/10 px-1.5 text-center text-[11px] tabular-nums"
            >
              {badge}
            </span>
          )}
          {keys && badge === undefined && (
            <span className="shrink-0 text-[11px] text-muted-foreground">{formatKeys(keys)}</span>
          )}
          {trailing && badge === undefined && !keys && trailing}
        </>
      )}
      {collapsed && badge !== undefined && badge > 0 && <span className="sr-only">{badge}</span>}
    </button>
  );
  if (!collapsed) return button;
  return (
    <WithTooltip label={label} keys={keys} badge={badge}>
      {button}
    </WithTooltip>
  );
}

/** The vendor apps this workspace can connect, as small marks. Schedule is built in, so it has none. */
function IntegrationLogoStrip({ features }: { features: Parameters<typeof integrationsOffered>[0] }) {
  // Some apps share a mark (PostHog Code and PostHog Inbox), so show each mark one time.
  const icons = [
    ...new Set(
      integrationsOffered(features)
        .filter((kind) => !INTEGRATION_CATALOG[kind].builtIn)
        .map((kind) => INTEGRATION_CATALOG[kind].icon)
    ),
  ];
  if (icons.length === 0) return null;
  return (
    // One fixed-height row: in a narrow sidebar the marks that do not fit wrap out of sight, whole.
    <span
      className="flex h-3 min-w-0 flex-1 flex-wrap justify-end gap-x-1.5 overflow-hidden"
      data-attr="nav-integrations-logos"
      aria-hidden
    >
      {icons.map((icon) => {
        const Logo = INTEGRATION_LOGOS[icon];
        return <Logo key={icon} className="h-3 w-3 shrink-0" />;
      })}
    </span>
  );
}

function IconButton({
  label,
  keys,
  active,
  onClick,
  children,
}: {
  label: string;
  keys?: string;
  active?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <WithTooltip label={label} keys={keys}>
      <button
        type="button"
        onClick={onClick}
        aria-label={label}
        className={cn(
          'app-region-no-drag flex h-8 w-8 shrink-0 items-center justify-center rounded-md transition-colors',
          active ? 'bg-secondary' : 'hover:bg-accent'
        )}
      >
        {children}
      </button>
    </WithTooltip>
  );
}

function WithTooltip({
  label,
  keys,
  badge,
  children,
}: {
  label: string;
  keys?: string;
  badge?: number;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="right" className="flex items-center gap-2">
        <span>{label}</span>
        {badge !== undefined && badge > 0 && <span className="tabular-nums text-muted-foreground">{badge}</span>}
        {keys && <span className="text-muted-foreground">{formatKeys(keys)}</span>}
      </TooltipContent>
    </Tooltip>
  );
}

/** Back and forward through the app's recent places, like a browser. ⌘← / ⌘→ and ⌘[ / ⌘] do the same. */
export function HistoryButtons({ showHistory = false }: { showHistory?: boolean }) {
  const historyActive = useNavigationStore((s) => s.route.view === 'history');
  const canBack = useNavigationStore((s) => s.backStack.length > 0);
  const canForward = useNavigationStore((s) => s.forwardStack.length > 0);
  const button = 'app-region-no-drag rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40 disabled:hover:bg-transparent';
  return (
    <>
      {showHistory && (
        <button
          type="button"
          className={cn(button, historyActive && 'bg-secondary text-foreground')}
          onClick={() => useNavigationStore.getState().navigate({ view: 'history' })}
          aria-label="History"
          aria-pressed={historyActive}
          title="History"
          data-attr="sidebar-history"
        >
          <History className="h-3.5 w-3.5" />
        </button>
      )}
      <button
        type="button"
        className={button}
        disabled={!canBack}
        onClick={() => useNavigationStore.getState().back()}
        aria-label="Back"
        title={`Back (${formatKeys('mod+left')})`}
        data-attr="nav-back"
      >
        <ArrowLeft className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        className={button}
        disabled={!canForward}
        onClick={() => useNavigationStore.getState().forward()}
        aria-label="Forward"
        title={`Forward (${formatKeys('mod+right')})`}
        data-attr="nav-forward"
      >
        <ArrowRight className="h-3.5 w-3.5" />
      </button>
      <NotificationSilenceButton />
    </>
  );
}
