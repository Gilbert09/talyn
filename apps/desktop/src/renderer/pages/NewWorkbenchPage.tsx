import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, FolderOpen, Globe2, History, Loader2 } from 'lucide-react';
import {
  defaultFleetModelForAgent,
  storedFleetModelForAgent,
  workbenchesOffered,
  type WorkbenchAgent,
  type WorkbenchEffort,
} from '@talyn/shared';
import { cn } from '../lib/utils';
import { api } from '../lib/api';
import { readSessionDefaults } from '../lib/sessionDefaults';
import { FOCUS_COMPOSER_EVENT, formatKeys } from '../lib/shortcuts';
import { fuzzyMatchPaths } from '../lib/workbenchFormat';
import { getWorkbenchBridge } from '../lib/workbenchBridge';
import { agentChoice, isUnreachable, runtimeChoice, useReadiness, type WorkbenchRuntime } from '../lib/readiness';
import { useNavigationStore } from '../stores/navigation';
import { useWorkspaceStore } from '../stores/workspace';
import { usePullRequestStore } from '../stores/pullRequests';
import { useWorkbenchStore, type NewWorkbenchPrefill } from '../stores/workbenches';
import { TooltipProvider } from '../components/ui/tooltip';
import { EffortPicker, ModelPicker, PlanToggle } from '../components/workbench/ComposerControls';
import { ComposerPopover, applyTrigger, findTrigger, type ComposerTrigger } from '../components/workbench/ComposerPopover';
import { ImageAttachButton, ImageAttachmentChips, ImageDropOverlay, useComposerImages, useImageDropZone } from '../components/workbench/useComposerImages';
import { useWorkspaceWorkbenches } from '../components/workbench/workbenchSelectors';
import {
  AgentPicker,
  ANY_REPOSITORY,
  BaseBranchField,
  ConnectAgentNotice,
  NoAgentNotice,
  ControlChip,
  CreateFromPopover,
  NEW_BRANCH,
  RepoPicker,
  RuntimeToggle,
  SourceChip,
  unconnectedAgents,
  type NewWorkbenchSource,
} from '../components/workbench/new/NewWorkbenchControls';
import { RecentWorkbenches } from '../components/workbench/new/RecentWorkbenches';
import {
  claudeImportAvailable,
  ContinueClaudeConversationDialog,
  useClaudeImportDialog,
} from '../components/workbench/new/ContinueClaudeConversation';
import { useCreateWorkbench } from '../components/workbench/new/useCreateWorkbench';
import { useRepoPaths } from '../components/workbench/new/useRepoPaths';
import { defaultRepositoryId, writeLastRepository } from '../components/workbench/new/lastRepository';
import { MarkdownTextarea } from '../components/workbench/MarkdownTextarea';

const PLACEHOLDER = 'Describe a task. @ references files. Enter creates and starts the session. ⇧Enter adds a line.';
const THREAD_PLACEHOLDER = 'What do you want to get done? A thread can work across repositories.';
const AGENTS: WorkbenchAgent[] = ['claude', 'codex', 'antigravity'];

/** A repository's local checkout, matched case-insensitively: a remote's case need not match GitHub's. */
export function localPathFor(paths: Record<string, string>, repoFullName: string | undefined): string | null {
  if (!repoFullName) return null;
  if (paths[repoFullName]) return paths[repoFullName];
  const want = repoFullName.toLowerCase();
  const key = Object.keys(paths).find((k) => k.toLowerCase() === want);
  return key ? paths[key] : null;
}

/**
 * Home, once the workspace has repositories: one composer. Enter creates a
 * workbench on the chosen repository, sends the text as its first message,
 * and opens it — the provisioning progress shows there.
 */
export function NewWorkbenchPage() {
  const route = useNavigationStore((s) => s.route);
  const workspaceId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const workspace = useWorkspaceStore((s) => s.workspaces.find((w) => w.id === s.currentWorkspaceId) ?? null);
  const repositories = useWorkspaceStore((s) => s.repositories);
  const openSettings = useWorkspaceStore((s) => s.openSettings);
  const openConnectAgent = useWorkspaceStore((s) => s.openConnectAgent);
  const navigate = useNavigationStore((s) => s.navigate);
  const sessionsOffered = useWorkspaceStore((s) => workbenchesOffered(s.features));
  const prRows = usePullRequestStore((s) => s.rows);
  const request = useWorkbenchStore((s) => s.newWorkbench);
  const workbenches = useWorkspaceWorkbenches();
  const readiness = useReadiness(workspaceId);
  const repoPaths = useRepoPaths();
  const { create, busy, error: createError, clearError } = useCreateWorkbench();

  const [prompt, setPrompt] = useState('');
  const [repositoryId, setRepositoryId] = useState(() =>
    sessionsOffered && route.view === 'home' && route.mode === 'thread'
      ? ANY_REPOSITORY
      : defaultRepositoryId(workspaceId, repositories)
  );
  // "Any repository" starts a thread; a repository starts a session.
  const mode = sessionsOffered && repositoryId === ANY_REPOSITORY ? 'thread' : 'session';
  const [baseBranch, setBaseBranch] = useState('');
  const [source, setSource] = useState<NewWorkbenchSource>(NEW_BRANCH);
  const [fromOpen, setFromOpen] = useState(false);
  // Read once: a change in Settings applies to the next new session, not to this draft.
  const [defaults] = useState(readSessionDefaults);
  const [runtime, setRuntime] = useState<WorkbenchRuntime>(defaults.runtime);
  const [runtimeTouched, setRuntimeTouched] = useState(false);
  const [agentSelection, setAgentSelection] = useState<{ agent: WorkbenchAgent; model?: string } | null>(null);
  const [effort, setEffort] = useState<WorkbenchEffort>(defaults.effort);
  const [planMode, setPlanMode] = useState(defaults.planMode);
  const [internetAccess, setInternetAccess] = useState(defaults.internetAccess);
  const autoCreatePr = defaults.autoCreatePr;
  const [pathError, setPathError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [trigger, setTrigger] = useState<ComposerTrigger | null>(null);
  const [active, setActive] = useState(0);
  const [filePaths, setFilePaths] = useState<Record<string, string[]>>({});
  const [loadingFileSource, setLoadingFileSource] = useState<string | null>(null);
  const effectiveRuntime = mode === 'thread' ? 'sandbox' : runtime;
  const images = useComposerImages(effectiveRuntime);
  const { dragging, dropProps } = useImageDropZone((files) => void images.attachFiles(files));

  const repo = repositories.find((r) => r.id === repositoryId) ?? null;
  const defaultBranch = workspace?.repos.find((r) => r.name.toLowerCase() === repo?.fullName.toLowerCase())?.defaultBranch ?? '';
  const repoPath = localPathFor(repoPaths.paths, repo?.fullName);
  const fileSource = repo
    ? effectiveRuntime === 'local' && repoPath
      ? `local:${repoPath}`
      : `repository:${repo.id}`
    : null;
  const repoPrs = useMemo(
    () =>
      prRows
        .filter((r) => r.state === 'open' && r.repositoryId === repositoryId)
        .sort((a, b) => Number(b.authored) - Number(a.authored) || b.number - a.number),
    [prRows, repositoryId]
  );
  const branchSuggestions = useMemo(
    () => [...new Set([defaultBranch, ...repoPrs.map((r) => r.summary.baseBranch)].filter(Boolean))],
    [defaultBranch, repoPrs]
  );

  const runtimes = useMemo(
    () => runtimeChoice({ sandbox: readiness.sandbox, local: readiness.local }),
    [readiness.sandbox, readiness.local]
  );
  const choiceFor = useCallback(
    (a: WorkbenchAgent) => agentChoice({ sandbox: readiness.sandbox, local: readiness.local }, effectiveRuntime, a),
    [readiness.sandbox, readiness.local, effectiveRuntime]
  );
  const wantedAgent = agentSelection?.agent ?? (effectiveRuntime === 'sandbox' ? readiness.sandbox?.usageFallback : undefined) ?? defaults.agent;
  const agent = choiceFor(wantedAgent).available ? wantedAgent : AGENTS.find((a) => choiceFor(a).available) ?? wantedAgent;
  const model = (agentSelection?.agent === agent ? agentSelection.model : undefined)
    ?? storedFleetModelForAgent(workspace?.settings, agent) ?? defaultFleetModelForAgent(agent);
  const agentOk = choiceFor(agent);
  const readinessKnown = !readiness.loading && (readiness.sandbox !== null || !workspaceId);

  // A repository that stops being watched (or a workspace switch) falls back to the default.
  useEffect(() => {
    if (mode !== 'thread' && !repositories.some((r) => r.id === repositoryId)) setRepositoryId(defaultRepositoryId(workspaceId, repositories));
  }, [repositories, repositoryId, workspaceId, mode]);

  useEffect(() => setTrigger(null), [repositoryId, effectiveRuntime, repoPath]);

  // The default runtime comes from Settings; when readiness refuses it and the other works, move there until the person chooses.
  useEffect(() => {
    if (mode === 'thread' || !readinessKnown || runtimeTouched || runtimes[runtime].available) return;
    const other: WorkbenchRuntime = runtime === 'sandbox' ? 'local' : 'sandbox';
    if (runtimes[other].available) setRuntime(other);
  }, [mode, readinessKnown, runtimeTouched, runtime, runtimes]);

  const focus = () => textareaRef.current?.focus();

  const applyPrefill = useCallback(
    (prefill: NewWorkbenchPrefill) => {
      if (prefill.repositoryId) setRepositoryId(prefill.repositoryId);
      if (prefill.prompt !== undefined) setPrompt(prefill.prompt);
      setBaseBranch(prefill.baseBranch ?? '');
      if (prefill.runtime) {
        setRuntime(prefill.runtime);
        setRuntimeTouched(true);
      }
      if (prefill.fromPullRequestId) {
        const row = usePullRequestStore.getState().rows.find((r) => r.id === prefill.fromPullRequestId);
        setSource({
          kind: 'pr',
          pullRequestId: prefill.fromPullRequestId,
          number: row?.number ?? 0,
          title: row?.summary.title ?? prefill.branch ?? 'Pull request',
          headBranch: row?.summary.headBranch ?? prefill.branch ?? '',
          baseBranch: row?.summary.baseBranch ?? prefill.baseBranch ?? '',
        });
      } else if (prefill.branch) {
        setSource({ kind: 'branch', branch: prefill.branch });
      } else {
        setSource(NEW_BRANCH);
      }
    },
    []
  );

  // Each "New workbench" request: apply its prefill once, then forget it so a later visit starts clean.
  useEffect(() => {
    const { prefill } = useWorkbenchStore.getState().newWorkbench;
    if (prefill) {
      applyPrefill(prefill);
      useWorkbenchStore.getState().clearNewWorkbenchPrefill();
    }
    focus();
  }, [request.seq, applyPrefill]);

  // "New thread" (the sidebar, the command palette) opens this page with "Any repository" chosen.
  useEffect(() => {
    if (!sessionsOffered) return;
    if (route.view === 'home' && route.mode === 'thread') setRepositoryId(ANY_REPOSITORY);
    else setRepositoryId((id) => (id === ANY_REPOSITORY ? defaultRepositoryId(workspaceId, repositories) : id));
    // Only a new navigation moves the choice. A change to the repository list must not.
  }, [route, sessionsOffered]);

  useEffect(() => {
    window.addEventListener(FOCUS_COMPOSER_EVENT, focus);
    return () => window.removeEventListener(FOCUS_COMPOSER_EVENT, focus);
  }, []);

  // ⌘I opens "Create from…" from anywhere on the page.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (mode === 'session' && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'i') {
        e.preventDefault();
        setFromOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mode]);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, Math.round(window.innerHeight * 0.4))}px`;
  }, [prompt]);

  const loadPaths = () => {
    if (mode !== 'session' || !repo || !fileSource || filePaths[fileSource] || loadingFileSource === fileSource) return;
    const requestedFileSource = fileSource;
    const local = effectiveRuntime === 'local' && repoPath
      ? getWorkbenchBridge()?.listFiles(repoPath)
      : null;
    setLoadingFileSource(requestedFileSource);
    (local ?? api.repositories.files(repo.id).then(({ paths }) => paths))
      .then((paths) => setFilePaths((current) => ({ ...current, [requestedFileSource]: paths })))
      .catch(() => setFilePaths((current) => ({ ...current, [requestedFileSource]: [] })))
      .finally(() => setLoadingFileSource((current) => current === requestedFileSource ? null : current));
  };

  const mentionItems = useMemo(
    () => trigger?.kind === 'mention' && fileSource ? fuzzyMatchPaths(trigger.query, filePaths[fileSource] ?? []) : [],
    [trigger, fileSource, filePaths]
  );

  const updateTrigger = (text: string, caret: number) => {
    const next = mode === 'session' ? findTrigger(text, caret) : null;
    setTrigger(next?.kind === 'mention' ? next : null);
    setActive(0);
    if (next?.kind === 'mention') loadPaths();
  };

  const pickMention = (path: string) => {
    if (!trigger) return;
    const next = applyTrigger(prompt, trigger, path);
    setPrompt(next.text);
    setTrigger(null);
    window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(next.caret, next.caret);
    });
  };

  // No cloud agent is connected (the sandbox itself is fine): the send button
  // stays live and asks to connect one, rather than sitting disabled with no way forward.
  const agentMissing =
    readinessKnown && effectiveRuntime === 'sandbox' && !agentOk.available && agentOk.connect !== undefined;
  const blockedReason = mode === 'session' && !repo
    ? 'Choose a repository.'
    : !runtimes[effectiveRuntime].available && !agentMissing
      ? runtimes[effectiveRuntime].reason
      : !agentOk.available && !agentMissing
        ? agentOk.reason
        : mode === 'session' && runtime === 'local' && repo && !repoPath
          ? `Choose the folder of your ${repo.fullName} checkout.`
          : null;
  const canCreate = Boolean(workspaceId && (mode === 'thread' || repo)) && !blockedReason && !busy && images.pendingUploads === 0;

  const submit = async (text: string) => {
    if (!canCreate || !workspaceId || (mode === 'session' && !repo)) return;
    if (agentMissing) {
      openConnectAgent(null, 'agent_required', 'start_session');
      return;
    }
    setPathError(null);
    const wb = await create({
      workspaceId,
      ...(mode === 'thread' ? { kind: 'thread' as const } : { repositoryId: repo!.id, repoFullName: repo!.fullName }),
      runtime: effectiveRuntime,
      agent,
      model,
      effort,
      planMode,
      internetAccess,
      autoCreatePr: mode === 'session' ? autoCreatePr : undefined,
      prompt: text,
      attachments: images.attachments.length ? images.attachments : undefined,
      baseBranch: mode === 'session' ? baseBranch.trim() || (source.kind === 'pr' ? source.baseBranch : undefined) : undefined,
      branch: mode === 'session' ? (source.kind === 'branch' ? source.branch : source.kind === 'pr' ? source.headBranch || undefined : undefined) : undefined,
      fromPullRequestId: mode === 'session' && source.kind === 'pr' ? source.pullRequestId : undefined,
      repoPath: mode === 'session' ? repoPath : undefined,
    });
    if (wb) {
      if (mode === 'session' && repo) writeLastRepository(workspaceId, repo.id);
      setPrompt('');
      images.clear();
      setSource(NEW_BRANCH);
    }
  };

  const chooseFolder = async () => {
    if (!repo) return;
    setPathError(null);
    const picked = await repoPaths.pickFolder(repo.fullName).catch((err: unknown) => {
      setPathError(err instanceof Error ? err.message : 'Could not read that folder.');
      return null;
    });
    if (picked?.repoFullName && picked.repoFullName.toLowerCase() !== repo.fullName.toLowerCase()) {
      setPathError(`That folder is a checkout of ${picked.repoFullName}, not ${repo.fullName}.`);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (trigger && (mentionItems.length > 0 || e.key === 'Escape')) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActive((index) => (index + 1) % Math.max(1, mentionItems.length));
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActive((index) => (index - 1 + mentionItems.length) % Math.max(1, mentionItems.length));
        return;
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && mentionItems[active]) {
        e.preventDefault();
        pickMention(mentionItems[active]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setTrigger(null);
        return;
      }
    }
    if (e.key === 'Tab' && e.shiftKey) {
      e.preventDefault();
      setPlanMode((v) => !v);
      return;
    }
    if (mode === 'session' && e.key === 'Escape' && (source.kind !== 'new' || baseBranch)) {
      e.preventDefault();
      setSource(NEW_BRANCH);
      setBaseBranch('');
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (prompt.trim() || images.attachments.length > 0) void submit(prompt);
    }
  };

  const claudeSandbox = agentChoice({ sandbox: readiness.sandbox, local: readiness.local }, 'sandbox', 'claude');
  const importBlockedReason = !runtimes.sandbox.available
    ? runtimes.sandbox.reason ?? 'Sandbox sessions are not available.'
    : !claudeSandbox.available
      ? claudeSandbox.reason ?? 'Claude is not available in a sandbox.'
      : null;
  const showImport = mode === 'session' && sessionsOffered && claudeImportAvailable();

  const error = createError ?? (mode === 'session' ? pathError : null);
  const unavailable = readinessKnown
    ? (mode === 'thread' ? ['sandbox'] as const : ['sandbox', 'local'] as const).filter(
        (r) => !runtimes[r].available && !(r === 'sandbox' && agentMissing)
      )
    : [];
  // Only when a sandbox session can start at all: otherwise "Sandbox unavailable" already says why.
  const missingAgents =
    readinessKnown && effectiveRuntime === 'sandbox' && runtimes.sandbox.available ? unconnectedAgents(agent, choiceFor) : [];
  const connectAgent = () => openSettings('agents');

  // The draft stays in this page's state, so a failed create comes back to it with the error.

  return (
    <TooltipProvider delayDuration={300}>
      <div className="h-full overflow-y-auto" data-attr="home-new-workbench">
        <div className="mx-auto flex w-full max-w-[760px] flex-col gap-8 px-6 pb-16 pt-[14vh]">
          <h1 className="text-center font-display text-2xl font-semibold tracking-tight">What do you want to build?</h1>

          <div className="space-y-2">
            <div
              {...dropProps}
              className={cn(
                'relative rounded-xl border border-border bg-card shadow-sm transition-colors focus-within:border-ring/60',
                busy && 'opacity-80'
              )}
            >
              <ImageDropOverlay dragging={dragging} className="rounded-xl" />
              {trigger && (
                <ComposerPopover
                  kind="mention"
                  items={mentionItems}
                  active={active}
                  loading={loadingFileSource === fileSource}
                  onPick={pickMention}
                  onHover={setActive}
                />
              )}
              <MarkdownTextarea
                ref={textareaRef}
                data-new-workbench-composer
                value={prompt}
                onChange={(e) => {
                  setPrompt(e.target.value);
                  if (createError) clearError();
                  updateTrigger(e.target.value, e.target.selectionStart);
                }}
                onClick={(e) => updateTrigger(prompt, e.currentTarget.selectionStart)}
                onKeyDown={onKeyDown}
                onPaste={images.onPaste}
                onBlur={() => setTrigger(null)}
                placeholder={mode === 'thread' ? THREAD_PLACEHOLDER : PLACEHOLDER}
                aria-label="Task"
                rows={3}
                disabled={busy}
                textClassName="px-4 pb-2 pt-4 text-[15px] leading-relaxed"
                className="block min-h-[96px] w-full resize-none border-0 bg-transparent placeholder:text-muted-foreground focus:outline-none focus:ring-0"
              />
              <ImageAttachmentChips attachments={images.attachments} pendingUploads={images.pendingUploads} onRemove={(index) => images.setAttachments((current) => current.filter((_, i) => i !== index))} />
              <div className="flex flex-wrap items-center gap-1 px-2 pb-2">
                <ImageAttachButton inputRef={images.fileInputRef} onFiles={(files) => void images.attachFiles(files)} />
                <RepoPicker
                  repositories={repositories}
                  value={repositoryId}
                  allowAnyRepository={sessionsOffered}
                  onChange={(id) => {
                    setRepositoryId(id);
                    setSource(NEW_BRANCH);
                    setBaseBranch('');
                    setPathError(null);
                  }}
                />
                {mode === 'session' && (
                  <>
                    <BaseBranchField
                      value={baseBranch}
                      onChange={setBaseBranch}
                      placeholder={(source.kind === 'pr' && source.baseBranch) || defaultBranch || 'main'}
                      suggestions={branchSuggestions}
                    />
                    <SourceChip source={source} onClear={() => setSource(NEW_BRANCH)} />
                    <CreateFromPopover
                      key={`${repositoryId}:${source.kind}`}
                      open={fromOpen}
                      onOpenChange={setFromOpen}
                      source={source}
                      onChange={(next) => {
                        setSource(next);
                        if (next.kind === 'pr' && !baseBranch) setBaseBranch(next.baseBranch);
                        focus();
                      }}
                      pullRequests={repoPrs}
                    />
                  </>
                )}
                <div className="ml-auto flex items-center gap-2">
                  <PlanToggle on={planMode} onToggle={() => setPlanMode((v) => !v)} />
                  <button
                    type="button"
                    onClick={() => void submit(prompt)}
                    disabled={!canCreate || (!prompt.trim() && images.attachments.length === 0)}
                    aria-label="Create and start"
                    title={blockedReason ?? `Create and start (${formatKeys('enter')})`}
                    data-attr="new-workbench-send"
                    className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-primary text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <ArrowUp className="h-4 w-4" />}
                  </button>
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1 px-1">
              {mode === 'session' && (
                <RuntimeToggle
                  value={runtime}
                  onChange={(r) => {
                    setRuntime(r);
                    setRuntimeTouched(true);
                  }}
                  choices={runtimes}
                />
              )}
              {effectiveRuntime === 'sandbox' && (
                <ControlChip
                  role="switch"
                  aria-checked={internetAccess}
                  aria-label="Internet access"
                  title={internetAccess ? 'Internet access on' : 'Internet access off'}
                  onClick={() => setInternetAccess((value) => !value)}
                >
                  <Globe2 className="h-3.5 w-3.5" />
                  <span>Internet {internetAccess ? 'on' : 'off'}</span>
                </ControlChip>
              )}
              {mode === 'session' && runtime === 'local' && repo && runtimes.local.available && (
                <ControlChip
                  onClick={() => void chooseFolder()}
                  title={repoPath ?? 'Choose the folder of your local checkout'}
                  data-attr="new-workbench-folder"
                  className={cn(!repoPath && 'text-warning hover:text-warning')}
                >
                  <FolderOpen className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate font-mono">{repoPath ? shortPath(repoPath) : 'Choose folder…'}</span>
                </ControlChip>
              )}
              <AgentPicker value={agent} onChange={(next) => setAgentSelection({ agent: next, ...(next === agent && { model }) })} choiceFor={choiceFor} onConnect={connectAgent} />
              <ModelPicker agent={agent} value={model} onChange={(next) => setAgentSelection({ agent, model: next })} unconnected={missingAgents.map((m) => m.agent)} />
              <EffortPicker model={model} value={effort} onChange={setEffort} />
              {showImport && (
                <ControlChip
                  onClick={() => useClaudeImportDialog.getState().setOpen(true)}
                  data-attr="new-workbench-claude-import"
                  className={cn(!sessionsOffered && 'ml-auto')}
                >
                  <History className="h-3.5 w-3.5" />
                  <span>Continue a Claude Code conversation</span>
                </ControlChip>
              )}
            </div>

            {(error || unavailable.length > 0 || agentOk.warning || missingAgents.length > 0 || agentMissing) && (
              <div className="space-y-0.5 px-2 text-xs" aria-live="polite">
                {error && (
                  <p role="alert" className="text-destructive">
                    {error}
                  </p>
                )}
                {unavailable.map((r) => (
                  <p key={r} className="text-muted-foreground" data-attr={`new-workbench-${r}-reason`}>
                    <span className="font-medium">{r === 'sandbox' ? 'Sandbox' : 'Local'} unavailable:</span>{' '}
                    {runtimes[r].reason}
                    {r === 'sandbox' && (
                      <>
                        {' '}
                        {isUnreachable(readiness.sandbox) ? (
                          <button
                            type="button"
                            className="underline underline-offset-2 hover:text-foreground disabled:opacity-60"
                            disabled={readiness.loading}
                            onClick={() => void readiness.refresh()}
                          >
                            {readiness.loading ? 'Retrying…' : 'Retry'}
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="underline underline-offset-2 hover:text-foreground"
                            onClick={() => openSettings('agents')}
                          >
                            Agents
                          </button>
                        )}
                      </>
                    )}
                  </p>
                ))}
                {agentOk.available && agentOk.warning && <p className="text-muted-foreground">{agentOk.warning}</p>}
                <ConnectAgentNotice agents={missingAgents} onConnect={connectAgent} />
                {agentMissing && (
                  <NoAgentNotice
                    onConnect={() => openConnectAgent(null, 'agent_required', 'start_session')}
                    onOpenPullRequests={() => navigate({ view: 'prs', tab: 'my_prs' })}
                  />
                )}
              </div>
            )}

          </div>

          <RecentWorkbenches workbenches={workbenches} />
          {showImport && (
            <ContinueClaudeConversationDialog
              workspaceId={workspaceId}
              repositories={repositories}
              blockedReason={readinessKnown ? importBlockedReason : null}
            />
          )}
        </div>
      </div>
    </TooltipProvider>
  );
}

function shortPath(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : path;
}
