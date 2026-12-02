/**
 * Workbenches — one branch of one repository, with a long-running agent chat,
 * a live diff, a terminal, scripts and checkpoints. See `docs/WORKBENCHES.md`.
 *
 * This module holds the vocabulary both runtimes share: the public shapes the
 * API returns, the runtime seam, the city-name picker and the "what is the next
 * thing to do with this branch" derivation. It is pure on purpose — the backend
 * (sandbox runtime) and the Electron main process (local runtime) both import
 * it, and neither may pull the other's dependencies in through here.
 */
import type { AgentEvent } from './index.js';
import type { AgentEventDraft } from './agentStream.js';
import type { WorkbenchInstructionCandidate } from './workbenchInstructions.js';
import type { WorkbenchConfig } from './workbenchConfig.js';
import type { WorkbenchImportedFrom } from './claudeSessionImport.js';
import type { SlackSessionSource } from './slack.js';
import type { MemoryReviewSessionSource } from './memoryReview.js';
import type { SandboxSize } from './sandboxSize.js';
import type { WorkbenchBackground, WorkbenchMessageTrigger } from './workbenchBackground.js';
import type { WorkbenchStartProgress } from './workbenchStartProgress.js';

// ============================================================================
// Vocabulary
// ============================================================================

/** Where the branch lives: a Talyn Fleet microVM, or a git worktree on the user's machine. */
export type WorkbenchRuntimeKind = 'sandbox' | 'local';

/** Which coding-agent CLI drives a chat. */
export type WorkbenchAgent = 'claude' | 'codex' | 'antigravity';

/**
 * A session works on one repository. A thread is a long conversation with no
 * repository: it plans work and starts sessions on repositories.
 */
export type WorkbenchKind = 'session' | 'thread';
export const WORKBENCH_KINDS: readonly WorkbenchKind[] = ['session', 'thread'];

/**
 * `moving`: Talyn is moving the session to a fresh sandbox (a newer image, or
 * more disk). Messages sent meanwhile queue, as they do while provisioning.
 */
export type WorkbenchStatus = 'provisioning' | 'ready' | 'moving' | 'error' | 'archived' | 'archiveError';

/** What both apps show while a session moves to a fresh sandbox. */
export const WORKBENCH_MOVING_MESSAGE = 'Moving to a fresh sandbox…';

/** The statuses in which a sent message waits in the queue for the sandbox. */
export function workbenchQueuesMessages(status: WorkbenchStatus): boolean {
  return status === 'provisioning' || status === 'moving';
}

/** The fleet's view of a sandbox workbench's microVM. Always `none` for a local workbench. */
export type WorkbenchSandboxState =
  | 'none'
  | 'creating'
  | 'running'
  | 'suspended'
  | 'lost'
  | 'deleted'
  | 'error';

export type WorkbenchChatStatus = 'idle' | 'running' | 'awaiting_input' | 'error';

/**
 * Reasoning effort, in Claude Code's vocabulary (`--effort`). Codex has no
 * `max`; `agentStream.ts` maps it to Codex's highest level.
 */
export type WorkbenchEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export const WORKBENCH_EFFORTS: readonly WorkbenchEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/** What a session or turn with no stored effort runs at. */
export const DEFAULT_WORKBENCH_EFFORT: WorkbenchEffort = 'high';

/**
 * The prompt-driven actions whose wording a workbench may override. Create PR
 * is not one: Talyn opens the PR itself (see `workbenchPullRequest.ts`).
 */
export type WorkbenchPromptAction = 'fix_checks' | 'resolve_conflicts' | 'address_review' | 'rename_branch';

/**
 * Why a message was sent, when it was not typed. `create_pr`: the agent gets
 * Talyn's hidden PR instructions with the short visible text, and the end of
 * the turn opens the pull request from its answer. `rename_branch`: the end of
 * the turn reads the branch the agent left checked out, and the session row
 * follows it.
 */
export type WorkbenchMessageIntent = 'create_pr' | 'rename_branch';

export const WORKBENCH_MESSAGE_INTENTS: readonly WorkbenchMessageIntent[] = ['create_pr', 'rename_branch'];

// ============================================================================
// Public shapes (what the API returns)
// ============================================================================

export interface WorkbenchDiffStat {
  added: number;
  removed: number;
  files: number;
}

/** Stored in the existing JSON column. The top-level totals are uncommitted. */
export interface WorkbenchStoredDiffStat extends WorkbenchDiffStat {
  uncommittedStats?: WorkbenchDiffStat;
  committedStats?: WorkbenchDiffStat;
}

export type WorkbenchDiffScope = 'combined' | 'uncommitted' | 'committed';

/**
 * Per-workbench overrides. Everything is optional: an absent key means "use
 * the repository's config file" (scripts) or "use Talyn's default" (prompts).
 */
export interface WorkbenchSettings {
  /** An idle archive of a sleeping box that uses the saved copy and does not wake it. Server-written. */
  archiveFromSaved?: boolean;
  /** Why the server archived the session on its own. Server-written. */
  autoArchivedReason?: 'idle';
  prUnlinked?: number;
  fleetSandboxId?: string;
  /**
   * Old boxes whose hibernated copy could not be restored. The reaper keeps
   * them, because an operator can sometimes recover the copy. Server-written.
   */
  keptSandboxIds?: string[];
  /** The fleet account the session runs on, and the one its next turn tries first. Server-written. */
  fleetAccountId?: string;
  /** Absent means internet access is on. */
  internetAccess?: boolean;
  /** Absent uses the device default. */
  autoCreatePr?: boolean;
  /** The size this session chose with a resize. Absent: the repository's size. Server-written. */
  sandboxSize?: SandboxSize;
  /** The size the session's current box was created at: the usage meter's weight. Server-written. */
  boxSize?: SandboxSize;
  /** A resize that waits for the running turn to end. Server-written. */
  resizeTo?: SandboxSize;
  /** Why the agent asked for the resize, for the note the person sees. Server-written. */
  resizeReason?: string;
  /**
   * When somebody asked to restart the session on a fresh box, to pick up
   * MCP servers and other box settings changed since the box was made. It
   * waits for the running turn to end. Server-written.
   */
  restartRequestedAt?: string;
  /** Why the restart was asked for, for the note the person sees. Server-written. */
  restartReason?: string;
  scripts?: {
    setup?: string | null;
    /** One command, or named run scripts. */
    run?: string | WorkbenchNamedRunScript[] | null;
    archive?: string | null;
    runMode?: WorkbenchRunMode;
  };
  prompts?: Partial<Record<WorkbenchPromptAction, string>> & {
    /** Extra instructions for a Create PR turn, appended to Talyn's hidden PR instructions. */
    create_pr?: string;
  };
}

export type WorkbenchRunMode = 'concurrent' | 'nonconcurrent';

export interface WorkbenchNamedRunScript {
  name: string;
  command: string;
  /** The script the Run button starts. Exactly one is the default after resolution. */
  default: boolean;
}

export interface Workbench {
  id: string;
  workspaceId: string;
  /** Absent on older servers: read absent as `session`. */
  kind?: WorkbenchKind;
  /** The thread this session belongs to. Null for a thread and for a session outside a thread. */
  threadId?: string | null;
  /** The session that started this session. */
  parentId?: string | null;
  /** Null for a thread. */
  repositoryId: string | null;
  /** `owner/name`, denormalised so a list renders without a repository lookup. '' for a thread. */
  repoFullName: string;
  /**
   * A slug, unique per workspace among live workbenches: words from the first
   * message, or a city. It named the branch and the local worktree directory.
   */
  name: string;
  /**
   * What the app shows, when set: a model-written title from the first
   * message, or one a person chose. Display only; it never renames the branch.
   * Null: show `name`. Use {@link workbenchDisplayName}.
   */
  title?: string | null;
  branch: string;
  baseBranch: string;
  runtime: WorkbenchRuntimeKind;
  /**
   * The agent selected when the workbench starts. A chat can use another
   * connected agent when the sandbox was created with both providers.
   */
  agent: WorkbenchAgent;
  /** The session model, inherited by chats that use the same agent. Older servers omit this field. */
  model?: string | null;
  /** Local runtime only: the device that owns the worktree. */
  deviceId: string | null;
  /** Local runtime only: the worktree's absolute path on that device. */
  localPath: string | null;
  /** Desktop-only result of an automatic local archive. */
  keptWorktree?: KeptWorktree | null;
  /** Sandbox runtime only: the fleet sandbox id. */
  sandboxId: string | null;
  sandboxState: WorkbenchSandboxState;
  status: WorkbenchStatus;
  /** The PR opened from this branch, once there is one. */
  pullRequestId: string | null;
  settings: WorkbenchSettings;
  /** Null until a diff has been computed once. */
  diffStat: WorkbenchDiffStat | null;
  uncommittedStats?: WorkbenchDiffStat | null;
  committedStats?: WorkbenchDiffStat | null;
  /**
   * Commits on the branch that are not on GitHub, from the last work check of
   * the box. Null when not known yet. Absent on older servers.
   */
  unpushedCommits?: number | null;
  /**
   * Why `status` is what it is, in words a person can act on — set on `error`
   * (what failed while provisioning) and cleared when there is nothing to say.
   */
  statusMessage?: string | null;
  /**
   * How far a sandbox start has got, while it runs. Null or absent: not
   * starting, or a server from before start progress.
   */
  startProgress?: WorkbenchStartProgress | null;
  /**
   * The linked pull request, as {@link nextWorkbenchAction} reads it. Present on
   * the single-workbench GET once a PR from this branch exists; null otherwise.
   */
  pr?: WorkbenchPullRequestSummary | null;
  /**
   * What went wrong, when provisioning or the sandbox failed; null otherwise.
   * The same words as `statusMessage` on an `error` status, kept separate so
   * an informational message ("Running the setup script") never reads as one.
   */
  error?: string | null;
  /** The open chats, oldest first. Embedded in the list and single GET responses. */
  chats?: WorkbenchChat[];
  /**
   * Where the session was started from, when it was not the app. Null or
   * absent: the app's own composer. Set once at creation and never changed.
   * A Slack source lets the UI draw "Open thread" (`permalink`).
   */
  source?: WorkbenchSource | null;
  /**
   * When Talyn last stored a copy of the changes (diff, file list and changed
   * files), so they show while the sandbox sleeps. Absent on older servers.
   */
  changesAt?: string | null;
  /** The stored copy's etag. Fetch the changes again when it moves. */
  changesEtag?: string | null;
  /** The space this session is in. Null or absent: Personal. */
  spaceId?: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** A scheduled loop that started a session. */
export interface LoopSessionSource {
  kind: 'loop';
  loopId: string;
  runId: string;
}

/** A rule (a workflow) whose `start_session` action started a session. */
export interface WorkflowSessionSource {
  kind: 'workflow';
  workflowId: string;
  runId: string;
  /**
   * The rule's integration. `slack` means a Slack thread follows the session:
   * the status reactions on the trigger message track it. Absent means GitHub.
   */
  integration?: 'github' | 'slack' | 'webhook' | 'linear' | 'github_issues' | 'posthog_inbox';
}

/** Where a session came from when the app composer did not start it. */
export type WorkbenchSource =
  | SlackSessionSource
  | LoopSessionSource
  | MemoryReviewSessionSource
  | WorkflowSessionSource;

/** The linked PR, narrowed to what the header's next-action button needs. */
export interface WorkbenchPullRequestSummary {
  number: number;
  url: string;
  state: 'open' | 'merged' | 'closed';
  mergeable: 'conflicting' | 'mergeable' | 'unknown';
  ciStatus: 'success' | 'failure' | 'pending' | 'none';
}

/** The image types a session upload accepts (`POST /workbenches/:id/attachments`). */
export const WORKBENCH_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
/** The video types a session upload accepts. The agent gets the file path, not the frames. */
export const WORKBENCH_VIDEO_TYPES = ['video/mp4', 'video/quicktime', 'video/webm'] as const;
export const WORKBENCH_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/**
 * Larger than the image limit, but bounded: the backend holds the upload in
 * memory and writes it into the sandbox in ~288 KB execs.
 */
export const WORKBENCH_MAX_VIDEO_BYTES = 50 * 1024 * 1024;

/** File extension → type, for the attachment types a session accepts. */
export const WORKBENCH_ATTACHMENT_EXTENSIONS: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
};

/** Type → the extension a stored attachment gets, so its preview can be read back. */
export const WORKBENCH_ATTACHMENT_FILE_EXTENSION: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
};

/**
 * `name` with an extension that agrees with `mimeType`. A name whose own
 * extension already agrees keeps it, so `clip.m4v` stays `clip.m4v`.
 */
export function workbenchAttachmentFileName(name: string, mimeType: string): string {
  const wanted = WORKBENCH_ATTACHMENT_FILE_EXTENSION[mimeType.toLowerCase()];
  if (!wanted) return name;
  const dot = name.lastIndexOf('.');
  const own = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  if (WORKBENCH_ATTACHMENT_EXTENSIONS[own] === mimeType.toLowerCase()) return name;
  return `${dot > 0 ? name.slice(0, dot) : name}.${wanted}`;
}

/**
 * The one type a text file goes up as. Clients upload every text file with it
 * and keep the file's own name, so `notes.md` stays `notes.md`.
 */
export const WORKBENCH_TEXT_TYPE = 'text/plain';
/** Small enough that a text file also fits inline in the new-session request. */
export const WORKBENCH_MAX_TEXT_BYTES = 1024 * 1024;

/** File extensions that the clients attach as text. */
export const WORKBENCH_TEXT_EXTENSIONS: readonly string[] = [
  'txt', 'text', 'md', 'markdown', 'mdx', 'rst', 'adoc', 'log', 'out', 'csv', 'tsv',
  'json', 'jsonl', 'ndjson', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env', 'properties',
  'xml', 'html', 'htm', 'css', 'scss', 'less', 'diff', 'patch', 'sql', 'graphql', 'gql', 'proto',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx', 'vue', 'svelte',
  'py', 'rb', 'go', 'rs', 'java', 'kt', 'kts', 'swift', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'php',
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'lua', 'pl', 'r', 'scala', 'ex', 'exs', 'erl', 'hs', 'clj', 'dart',
  'tf', 'hcl', 'gradle', 'dockerfile', 'makefile', 'gitignore', 'editorconfig', 'lock',
];

/** Declared types that are text, besides `text/*`. */
const TEXT_APPLICATION_TYPES = [
  'application/json', 'application/x-ndjson', 'application/xml', 'application/yaml', 'application/x-yaml',
  'application/toml', 'application/sql', 'application/javascript', 'application/x-sh', 'application/x-httpd-php',
];

/**
 * True when a picked file is a text file the session takes. The extension
 * decides first, because systems label some code files with other types
 * (`.ts` comes as `video/mp2t`).
 */
export function isWorkbenchTextFile(file: { name: string; type?: string | null }): boolean {
  const name = file.name.toLowerCase();
  const dot = name.lastIndexOf('.');
  const extension = dot >= 0 ? name.slice(dot + 1) : name;
  if (WORKBENCH_TEXT_EXTENSIONS.includes(extension)) return true;
  const type = (file.type ?? '').split(';', 1)[0].trim().toLowerCase();
  return type.startsWith('text/') || TEXT_APPLICATION_TYPES.includes(type);
}

/**
 * True when the bytes are UTF-8 text: valid UTF-8 and no NUL byte. Written
 * out by hand so that it runs the same in Node, browsers and React Native.
 */
export function isWorkbenchTextContent(bytes: Uint8Array): boolean {
  let i = 0;
  while (i < bytes.length) {
    const byte = bytes[i];
    if (byte === 0) return false;
    if (byte < 0x80) {
      i += 1;
      continue;
    }
    let length: number;
    let min: number;
    if (byte >= 0xc2 && byte <= 0xdf) { length = 2; min = 0x80; }
    else if (byte >= 0xe0 && byte <= 0xef) { length = 3; min = 0x800; }
    else if (byte >= 0xf0 && byte <= 0xf4) { length = 4; min = 0x10000; }
    else return false;
    if (i + length > bytes.length) return false;
    let code = byte & (0xff >> (length + 1));
    for (let k = 1; k < length; k += 1) {
      const next = bytes[i + k];
      if ((next & 0xc0) !== 0x80) return false;
      code = (code << 6) | (next & 0x3f);
    }
    if (code < min || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return false;
    i += length;
  }
  return true;
}

export function isWorkbenchVideoType(mimeType: string): boolean {
  return (WORKBENCH_VIDEO_TYPES as readonly string[]).includes(mimeType.toLowerCase());
}

/** The upload limit for one attachment of this type. */
export function workbenchAttachmentMaxBytes(mimeType: string): number {
  if (isWorkbenchVideoType(mimeType)) return WORKBENCH_MAX_VIDEO_BYTES;
  return mimeType.toLowerCase() === WORKBENCH_TEXT_TYPE ? WORKBENCH_MAX_TEXT_BYTES : WORKBENCH_MAX_IMAGE_BYTES;
}

/** Added to the prompt when a video is attached: no agent can watch one directly. */
export const WORKBENCH_VIDEO_PROMPT_NOTE =
  'An agent cannot watch a video directly. To see a video, extract frames from it (for example with ffmpeg, when it is installed) and read them as images.';

/** A file attached to a message. Exactly one of `dataBase64` / `path` is set. */
export interface WorkbenchAttachment {
  name: string;
  mimeType: string;
  /** Inline content (small files, images pasted into the composer). */
  dataBase64?: string;
  /** A path inside the workbench (a file the user picked from the tree). */
  path?: string;
}

/**
 * A message sent while a turn was running.
 *
 * A sandbox `exec` has no stdin, so there is no mid-turn steering: a message
 * sent during a turn is queued and drained, in order, when the turn ends.
 */
/** An agent that wrote a message for the person: the session's thread. */
export interface WorkbenchMessageSender {
  kind: 'thread';
  threadId: string;
  name: string;
}

export interface WorkbenchQueuedMessage {
  id: string;
  text: string;
  attachments?: WorkbenchAttachment[];
  planMode?: boolean;
  model?: string;
  effort?: WorkbenchEffort;
  intent?: WorkbenchMessageIntent;
  /**
   * Who wrote the message. `talyn`: Talyn wrote it to wake a thread when one
   * of its sessions changed. Absent means `user`.
   */
  origin?: 'user' | 'talyn';
  /**
   * Why Talyn wrote it: a wake-up, a background job that exited, or a pull
   * request retry after a failure the agent can fix. Set only
   * with `origin: 'talyn'`. The transcript's user-message event carries it as
   * `talyn.trigger`, so the clients show the turn as a system row.
   */
  trigger?: WorkbenchMessageTrigger;
  /**
   * Set when the session's thread wrote the message with
   * `talyn_send_session_message`, for example to answer a question. The
   * transcript's user-message event carries it as `talyn.sender`.
   */
  sender?: WorkbenchMessageSender;
  queuedAt: string;
  /**
   * A teammate who prompted this session from a space, and pays for its turn
   * (Teams and Spaces). Absent means the session's owner.
   */
  payer?: WorkbenchTurnPayer;
  /**
   * Set while the message waits for a free sandbox. Its turn started, the
   * fleet had no room to wake the box, and the message went back to the head
   * of the queue. Its user message is already in the transcript, in `turn`.
   * Absent for an ordinary queued message.
   */
  capacityWait?: WorkbenchCapacityWait;
  /**
   * Set when Talyn replaced the box because its host did not answer, before
   * the agent of `turn` started. The turn does not fail over again, and its
   * wait for a box keeps the bound that started at `waitStartedAt`.
   */
  hostFailover?: WorkbenchHostFailover;
}

/** A message whose box Talyn replaced because its host did not answer. See `WorkbenchQueuedMessage.hostFailover`. */
export interface WorkbenchHostFailover {
  turn: number;
  /** When Talyn replaced the box. */
  at: string;
  /** When the turn's wait for a box started, before the failover. */
  waitStartedAt: string;
}

/**
 * Who pays for a turn in a teammate's session. The turn runs on the payer's
 * agent subscription, GitHub account and box-hours. `workspaceId` is the
 * payer's own workspace; the backend never sends it to a client.
 */
export interface WorkbenchTurnPayer {
  userId: string;
  workspaceId?: string;
  githubLogin: string | null;
  avatarUrl: string | null;
}

/**
 * The chat is not running, and the message at the head of its queue waits for
 * a free sandbox. Its turn did not end: Talyn tries it again. A turn that
 * leaves `running` for this wait is not finished, so it must not notify.
 */
export function chatWaitsForSandbox(chat: { status: WorkbenchChatStatus; queuedMessages?: WorkbenchQueuedMessage[] | null }): boolean {
  return chat.status !== 'running' && Boolean(chat.queuedMessages?.[0]?.capacityWait);
}

/** A queued message that waits for a free sandbox. See `WorkbenchQueuedMessage.capacityWait`. */
export interface WorkbenchCapacityWait {
  /** The turn the message keeps. The transcript shows its user message there. */
  turn: number;
  /** When the wait started. The wait ends with an error 30 minutes after it. */
  startedAt: string;
  /** When Talyn tries to start the turn again. */
  retryAt: string;
  /** How many tries the fleet refused. */
  attempts: number;
  /**
   * What the last refusal said. `capacity`: the fleet has no room, or it
   * throttles the workspace ("Waiting for a free sandbox"). `waking`: the
   * fleet is restoring the box, or could not fetch its hibernated copy yet
   * ("Waking the sandbox"). `replacing`: the box was lost before the agent
   * started, and Talyn is starting a new one that runs the message when it is
   * ready ("Starting a new sandbox"). `moving`: the box's host is full, and
   * the fleet is moving the sleeping box to another host ("Moving the sandbox
   * to another host").
   */
  reason: 'capacity' | 'waking' | 'replacing' | 'moving';
  /**
   * When the box's fleet host first did not answer in this wait. After a short
   * bound, Talyn replaces the box on another host. Absent when the last refusal came from a host that answers.
   */
  hostSilentSince?: string;
  /**
   * When the fleet first said in this wait that it moves the box to another
   * host. After a bound, Talyn starts a new box instead. Absent when the last
   * refusal was not a move.
   */
  movingSince?: string;
}

export interface WorkbenchChat {
  resumeAt?: string | null;
  resumeReason?: string | null;
  id: string;
  workbenchId: string;
  title: string;
  agent: WorkbenchAgent;
  model: string | null;
  effort: WorkbenchEffort | null;
  planMode: boolean;
  /** The CLI's own session id (`--resume` / `codex exec resume`). Null before the first turn. */
  agentSessionId: string | null;
  status: WorkbenchChatStatus;
  queuedMessages: WorkbenchQueuedMessage[];
  /** Set when the chat continues a local Claude Code conversation. */
  importedFrom?: WorkbenchImportedFrom | null;
  /** Set while a running turn waits for its sleeping sandbox to restore. Absent otherwise. */
  phase?: 'restoring' | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * One stored transcript event. `seq` is per chat and monotonic; `turn` counts
 * the user messages that produced it, starting at 1. The event itself is the
 * Claude stream-json shape `transcript.ts` renders — Codex output is converted
 * to it by `agentStream.ts`.
 */
export interface WorkbenchEvent {
  chatId: string;
  seq: number;
  turn: number;
  event: AgentEvent;
  /** When the backend stored the event (ISO 8601). Absent on older servers and on unsent local events. */
  createdAt?: string;
}

/** A session or thread whose transcript matches a search (`GET /workbenches/search`). */
export interface WorkbenchTranscriptMatch {
  workbench: Workbench;
  chatId: string;
  seq: number;
  /** `user`: a message a person sent. `assistant`: the agent's text. */
  role: 'user' | 'assistant';
  /** The text around the first match, on one line. */
  snippet: string;
}

/** The shortest search that `GET /workbenches/search` runs. A shorter one answers no matches. */
export const TRANSCRIPT_SEARCH_MIN_LENGTH = 3;

/** A hidden commit under `refs/talyn/checkpoints/<chatId>/<turn>`. See `workbenchGit.ts`. */
export interface WorkbenchCheckpoint {
  chatId: string;
  turn: number;
  ref: string;
  sha: string;
  createdAt: string;
}

export type WorkbenchChangedFileStatus = 'added' | 'modified' | 'deleted' | 'renamed';

export interface WorkbenchChangedFile {
  path: string;
  /** Set for a rename: the path on the base side. */
  oldPath?: string;
  status: WorkbenchChangedFileStatus;
  added: number;
  removed: number;
  binary: boolean;
}

export interface WorkbenchChanges {
  files: WorkbenchChangedFile[];
  /** Absent on older servers. `files` keeps the combined diff. */
  uncommitted?: WorkbenchChangedFile[];
  committed?: WorkbenchChangedFile[];
  uncommittedStats?: WorkbenchDiffStat;
  committedStats?: WorkbenchDiffStat;
  /** The merge-base sha the diff was taken against. */
  base: string;
  headSha: string;
  /**
   * Set when the list came from Talyn's stored copy because the box was
   * asleep: the ISO time the copy was taken. Absent on a live read.
   */
  snapshotAt?: string;
  /** `stored` when the answer came from Talyn's copy. Absent on a live read and on older servers. */
  source?: WorkbenchChangesSource;
  /** Why the stored copy answered. */
  storedReason?: WorkbenchStoredReason;
  /** The stored copy's etag. Send it as `If-None-Match` to get a 304 when nothing moved. */
  etag?: string;
  /** The sandbox the copy was taken on. */
  sandboxId?: string;
  /** The merge base the stored diff was taken against. */
  mergeBase?: string;
  /** Whether the stored copy has the diff. Absent: a live read, or a server with no stored diff. */
  patch?: { available: boolean; tooLarge?: boolean };
  /** Whether the stored copy has the repository's file list (`files` is the changed files). */
  fileList?: { available: boolean };
  /**
   * Set when the copy may be out of date: `sandbox_replaced` when the session
   * moved to a new sandbox after the copy, `list_newer` when a later list
   * read found other changes than the stored diff.
   */
  stale?: 'sandbox_replaced' | 'list_newer';
}

/** Where a read of a session's work came from. */
export type WorkbenchChangesSource = 'live' | 'stored' | 'github';

/** Why a stored copy answered instead of the sandbox. */
export type WorkbenchStoredReason = 'asleep' | 'waking' | 'archived' | 'lost' | 'starting' | 'fleet_unreachable';

/** A diff of the session. Set `snapshotAt` and `source` when it did not come from the sandbox now. */
export interface WorkbenchDiff {
  patch: string;
  snapshotAt?: string;
  source?: WorkbenchChangesSource;
  /** For a `github` answer: the commits the diff is between. */
  mergeBase?: string;
  headSha?: string;
}

/** The repository's files. `snapshotAt` is set when the list is Talyn's stored copy. */
export interface WorkbenchFileList {
  paths: string[];
  snapshotAt?: string;
  source?: WorkbenchChangesSource;
}

/** One file. `source` and `snapshotAt` say where it came from when not the sandbox now. */
export interface WorkbenchFileContent {
  content: string;
  binary: boolean;
  snapshotAt?: string;
  source?: WorkbenchChangesSource;
  /** For a `github` answer: the commit the file was read at. */
  ref?: string;
}

/** The agent's to-do list, from Claude's `TodoWrite` or Codex's `todo_list` item. */
export interface WorkbenchTodo {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  activeForm?: string;
}

/** How full the agent's context window is, as of the last model call. */
export interface WorkbenchContextUsage {
  usedTokens: number;
  contextWindow: number;
  /** True when the window is known. False when it is an estimate. */
  windowKnown: boolean;
  /** usedTokens / contextWindow, clamped to [0, 1]. */
  fraction: number;
}

// ============================================================================
// Request shapes (what the API accepts)
// ============================================================================

export interface CreateWorkbenchInput {
  workspaceId: string;
  /** Absent means `session`. A thread takes no repository, branch or pull request. */
  kind?: WorkbenchKind;
  /** Required for a session. Refused for a thread. */
  repositoryId?: string;
  /** Put the new session in this thread (a thread of the same workspace). */
  threadId?: string;
  parentId?: string;
  notifyParent?: boolean;
  runtime: WorkbenchRuntimeKind;
  agent: WorkbenchAgent;
  internetAccess?: boolean;
  autoCreatePr?: boolean;
  model?: string;
  baseBranch?: string;
  /** An existing branch to check out. Absent: a new branch named after the workbench. */
  branch?: string;
  /** Start from an open PR's head branch, linking the workbench to it. */
  fromPullRequestId?: string;
  name?: string;
  /** The first message of the first chat. */
  prompt?: string;
  /**
   * The text the session's name, branch and first chat title are made from,
   * when it differs from `prompt`. The app sends it when the first message
   * goes separately (with attachments), so the session is not named after a
   * city. Slack sends it because its prompt starts with Talyn's own framing,
   * which would name every branch the same.
   */
  namingText?: string;
  deviceId?: string;
  localPath?: string;
  /**
   * Local only: the desktop named `branch` itself (from the prompt, with the
   * workspace prefix), so no person chose it. Such a branch is Talyn's to
   * rename after the first turn. Ignored with `fromPullRequestId`.
   */
  branchGenerated?: boolean;
}

/**
 * Ask Talyn for a better name for a LOCAL session's branch
 * (`POST /workbenches/:id/branch-name`). With neither `title` nor
 * `suggestion`, it only checks: `suggest` means "ask your model, then call
 * again". `title` is the agent's PR title; `suggestion` is a model's one-line
 * answer. Talyn turns either into a slug, adds the prefix and makes it unique.
 */
/**
 * `POST /workbenches/:id/thread`: continue a session as a thread. The session
 * becomes the thread's first session, and the thread's first message is a
 * recap of the session's chat.
 */
export interface ContinueWorkbenchAsThreadInput {
  /** Added after the recap, as what the person wants next. */
  prompt?: string;
  /** Default: the session's agent. */
  agent?: WorkbenchAgent;
  model?: string;
}

export interface NameWorkbenchBranchInput {
  /** The chat whose turn just ended: its own `running` status does not count as busy. */
  chatId?: string;
  title?: string;
  suggestion?: string;
}

/**
 * `rename`: the attempt is claimed and the name is free now, but the row has
 * not changed. Rename the local branch, then confirm. `keep`: decided, never
 * ask again. `not_now`: ask again after a later turn.
 */
export type WorkbenchBranchNameDecision =
  | { outcome: 'rename'; from: string; to: string }
  | { outcome: 'suggest' }
  | { outcome: 'keep'; reason: string }
  | { outcome: 'not_now'; reason: string };

/** `POST /workbenches/:id/branch-name/confirm`, after the local `git branch -m from to` succeeded. */
export interface ConfirmWorkbenchBranchNameInput {
  from: string;
  to: string;
}

/** `refused`: the row did not move. Rename the local branch back. */
export type ConfirmWorkbenchBranchNameResult =
  | { outcome: 'renamed'; workbench: Workbench }
  | { outcome: 'refused'; reason: 'name_taken' | 'row_changed' };

/** POST /workbenches/archive: the sessions it archived, and each id it could not archive with the reason. */
export interface ArchiveWorkbenchesResult {
  archived: Workbench[];
  /** `busy`: the session works now (a turn, script, background job or wake-up), so it stays. */
  failed: Array<{ id: string; error: string; busy?: true }>;
}

export interface UpdateWorkbenchInput {
  /** The local runtime reports a branch after checkout. */
  branch?: string;
  /** Both fields identify a local session moved to this device. */
  deviceId?: string;
  localPath?: string;
  /** A rename. Also sets `title` to the new name, so a generated title cannot replace it. */
  name?: string;
  /** A display title a person chose. Null or blank clears it. */
  title?: string | null;
  /**
   * A model-written title (the local runtime reports it). Applied only while
   * the session has no title, so it never replaces a person's choice.
   */
  generatedTitle?: string;
  settings?: WorkbenchSettings;
}

export interface CreateWorkbenchChatInput {
  title?: string;
  model?: string;
  effort?: WorkbenchEffort;
  planMode?: boolean;
}

export interface UpdateWorkbenchChatInput {
  title?: string;
  /** Stops a running turn, then continues the chat with this agent. */
  agent?: WorkbenchAgent;
  model?: string | null;
  effort?: WorkbenchEffort | null;
  planMode?: boolean;
}

export interface SendWorkbenchMessageInput {
  text: string;
  attachments?: WorkbenchAttachment[];
  planMode?: boolean;
  model?: string;
  effort?: WorkbenchEffort;
  /** The transcript shows `text`; the intent's hidden instructions go to the agent only. */
  intent?: WorkbenchMessageIntent;
}

/** A local runtime reports its chat state to the backend, which owns the row. */
export interface UpdateLocalWorkbenchChatInput {
  status: WorkbenchChatStatus;
  agentSessionId?: string | null;
}

/**
 * A hosted preview link (`POST /workbenches/:id/ports/:port/ticket`). `url`
 * signs in once and expires at `expiresAt`. `origin` is the preview's host,
 * which stays the same for this session and port.
 */
export interface WorkbenchPreviewLink {
  url: string;
  origin: string;
  port: number;
  expiresAt: string;
}

// ============================================================================
// WebSocket payloads
// ============================================================================

export interface WorkbenchScriptFrame {
  generation?: string;
  offset?: number;
  snapshot?: boolean;
  running?: boolean;
  workbenchId: string;
  name: string;
  stream: 'stdout' | 'stderr' | 'exit';
  data?: string;
  exitCode?: number | null;
}

/** Why a runtime or an agent cannot run now. `message` is shown to the user as it is. */
export interface WorkbenchReadinessReason {
  code:
    | 'flag_off'
    | 'fleet_disabled'
    | 'fleet_not_deployed'
    | 'fleet_not_allowed'
    | 'agent_not_connected'
    | 'agent_reauth_required'
    | (string & {});
  message: string;
}

export interface WorkbenchAgentReadiness {
  ok: boolean;
  reason?: WorkbenchReadinessReason;
}

/**
 * What the backend can run for a workspace, asked BEFORE a create so the UI can
 * disable a choice with its reason instead of failing late. The create route
 * checks the same answer.
 */
export interface WorkbenchReadiness {
  sandbox: {
    ok: boolean;
    reasons: WorkbenchReadinessReason[];
    agents: Record<'claude' | 'codex', WorkbenchAgentReadiness> & Partial<Record<'antigravity', WorkbenchAgentReadiness>>;
    /** Default to this agent when the other has exhausted its usage. */
    usageFallback?: WorkbenchAgent;
  };
}

/** What this machine can run for a local workbench (from Electron main). */
export interface WorkbenchLocalReadiness {
  claude: { ok: boolean; path?: string };
  codex: { ok: boolean; path?: string };
  pty: { ok: boolean; error?: string };
  git: { ok: boolean; path?: string };
}

/** Payload per workbench WS event type. The type names are in `WSEventType`. */
export interface WorkbenchWsPayloads {
  'workbench:updated': { workbench: Workbench };
  'workbench:deleted': { id: string };
  'workbench:chat': { chat: WorkbenchChat };
  'workbench:event': { chatId: string; events: WorkbenchEvent[] };
  'workbench:script': WorkbenchScriptFrame;
  /** A session's background jobs and wake-ups, whole, after any change. Owner only. */
  'workbench:background': WorkbenchBackground;
}

// ============================================================================
// The runtime seam
// ============================================================================

export interface WorkbenchExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
}

export interface WorkbenchExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export interface WorkbenchTurnRequest {
  chatId: string;
  turn: number;
  agent: WorkbenchAgent;
  prompt: string;
  model?: string;
  effort?: WorkbenchEffort;
  planMode: boolean;
  /** The CLI session to continue. Absent on a chat's first turn. */
  resumeSessionId?: string;
  appendSystemPrompt?: string;
  attachments?: WorkbenchAttachment[];
}

export interface WorkbenchTurnOutcome {
  /** The CLI's session id, as the stream reported it. */
  sessionId: string | null;
  isError: boolean;
  /** The agent's final message, or the error text. */
  resultText: string;
  cancelled: boolean;
}

/**
 * What a runtime can do. Both implement it: the sandbox runtime in the backend
 * (over the fleet's `/exec`), the local runtime in the Electron main process
 * (over `child_process`). Git work goes through `exec` with the argv builders in
 * `workbenchGit.ts`, so the two runtimes cannot disagree about a git command.
 *
 * This is documentation of the seam as much as a type: a method a runtime
 * cannot honour should reject with a clear error, never resolve with a guess.
 */
export interface WorkbenchRuntime {
  readonly kind: WorkbenchRuntimeKind;
  /**
   * Run one agent turn: spawn the CLI, parse its stream with `agentStream.ts`,
   * hand each event to `onEvent` (unsequenced — the caller assigns `seq`), and
   * resolve when the process exits.
   */
  startTurn(
    request: WorkbenchTurnRequest,
    onEvent: (event: AgentEventDraft) => void
  ): Promise<WorkbenchTurnOutcome>;
  /** Stop the running turn for `chatId`. Resolves once the process is gone. */
  cancelTurn(chatId: string): Promise<void>;
  exec(argv: string[], opts?: WorkbenchExecOptions): Promise<WorkbenchExecResult>;
  /** Working tree (including untracked files) vs the merge-base with `base`. */
  diff(base: string): Promise<WorkbenchChanges>;
  readFile(relativePath: string): Promise<{ content: string; binary: boolean }>;
  /** Tracked and untracked, gitignored files excluded. */
  listFiles(): Promise<string[]>;
  /** Sandbox: suspend the microVM. Local: a no-op. */
  suspend(): Promise<void>;
  /** Sandbox: delete the microVM. Local: remove the worktree. */
  destroy(): Promise<void>;
}

// ============================================================================
// The local bridge (Electron preload → `window.electron.workbench`)
// ============================================================================

/** A local worktree before an archive deletes it. */
export interface LocalWorktreeStatus {
  /** False: Talyn did not make this folder, so it never removes it. */
  managed: boolean;
  exists: boolean;
  branch: string | null;
  /** Changed, staged and untracked paths, at most {@link LOCAL_WORKTREE_STATUS_FILES_MAX}. */
  uncommitted: string[];
  uncommittedCount: number;
  /** Commits on HEAD that no remote has. Null when the repository has no remote. */
  unpushed: number | null;
}

export interface KeptWorktree {
  reason: 'uncommitted';
  files: number;
  path: string;
  names: string[];
}

export interface LocalArchiveResult {
  keptWorktree: KeptWorktree | null;
}

export const LOCAL_WORKTREE_STATUS_FILES_MAX = 20;

export type RestoreWorktreeResult =
  | { ok: true; branch: string }
  | {
      ok: false;
      reason: 'not_managed' | 'path_taken' | 'repository_missing' | 'branch_missing' | 'branch_busy';
      message: string;
    };

/**
 * The `window.electron.workbench` API the desktop preload exposes. Every
 * argument and result crosses IPC, so everything here is structured-clone
 * serialisable: no functions except the subscription callbacks, no classes.
 */
export interface WorkbenchLocalBridge {
  /**
   * `git worktree add` from a local clone, or clone first when only a URL is given.
   * With `newBranch`, `branch` is only a wish: main adds a suffix when a local or
   * remote branch already has that name, and returns the name it used. An older
   * main process ignores `newBranch` and returns no `branch`.
   *
   * Main fetches from the remote whose URL is `repoFullName`, else from the
   * only remote. With no remote it makes the worktree from the local base
   * branch, and `notice` says so.
   */
  createWorktree(input: {
    repoPath?: string;
    cloneUrl?: string;
    /** `owner/name` on GitHub: picks the remote to fetch from. */
    repoFullName?: string;
    workbenchId: string;
    name: string;
    branch: string;
    baseBranch: string;
    newBranch?: boolean;
  }): Promise<{ path: string; branch?: string; notice?: string }>;
  /**
   * Archive a session's worktree: stop the session's processes (by its
   * `workbenchId`, the session id), then `git worktree remove` and prune.
   * The branch stays, so `restoreWorktree` can make the folder again. Without
   * `force` main refuses a worktree with uncommitted changes. Only a folder
   * Talyn made under its own worktree root is ever removed.
   */
  removeWorktree(input: { path: string; workbenchId: string; force?: boolean }): Promise<void>;
  /** Finish a backend archive once. The result is saved on this computer. */
  processArchivedWorktree?(input: { path: string; workbenchId: string }): Promise<LocalArchiveResult>;
  /**
   * What an archive would lose: the worktree's uncommitted changes and its
   * commits that no remote has. Optional: an older main process does not have it.
   */
  inspectWorktree?(path: string): Promise<LocalWorktreeStatus>;
  /**
   * After an archive: `git worktree add <path> <branch>` again, at the same
   * path. Optional: an older main process does not have it.
   */
  restoreWorktree?(input: { path: string; workbenchId: string; branch: string }): Promise<RestoreWorktreeResult>;
  takeOverWorktree?(input: { repoPath: string; repoFullName: string; workbenchId: string; name: string; branch: string; baseBranch: string }): Promise<RestoreWorktreeResult & { path?: string }>;
  startTurn(input: {
    workbenchId: string;
    chatId: string;
    turn: number;
    path: string;
    agent: WorkbenchAgent;
    prompt: string;
    model?: string;
    effort?: WorkbenchEffort;
    planMode: boolean;
    resumeSessionId?: string;
    appendSystemPrompt?: string;
    /** Overrides Claude Code's commit co-author setting for this turn. */
    claudeCoAuthoredBy?: boolean;
    attachments?: WorkbenchAttachment[];
    /**
     * The text of the repository's Talyn instructions when they apply to this
     * agent; null when there are none, so a file written for an earlier turn
     * is removed. Absent from an older renderer: the files are left alone.
     */
    repositoryInstructions?: string | null;
  }): Promise<void>;
  cancelTurn(chatId: string): Promise<void>;
  /**
   * The chat ids whose agent turn process runs in main now. Optional: an
   * older main process does not have it.
   */
  runningTurns?(): Promise<string[]>;
  /**
   * Stop every agent turn, script and terminal of one session on this machine,
   * for an archive. Optional: an older main process does not have it.
   */
  stopWorkbench?(workbenchId: string): Promise<void>;
  /**
   * A display title from the first message, by the local agent CLI with a
   * cheap model. Null on any failure. Optional: an older main process does
   * not have it.
   */
  generateTitle?(input: { agent: WorkbenchAgent; message: string }): Promise<string | null>;
  /**
   * A model's one-line branch name for the work, by the local agent CLI with
   * the title call's cheap model. The raw answer, or null on any failure:
   * Talyn reads it. Optional: an older main process does not have it.
   */
  suggestBranchName?(input: {
    agent: WorkbenchAgent;
    message: string;
    changedFiles: string[];
    finalMessage: string;
  }): Promise<string | null>;
  /**
   * `git branch -m from to` in a Talyn worktree, only while `from` is its
   * current branch and has no upstream. Checked in main, not trusted from the
   * caller. Optional: an older main process does not have it.
   */
  renameBranch?(input: { path: string; from: string; to: string }): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Run argv steps (see `workbenchGit.ts` `GitStep`) in `path`, in order, stopping at the first failure. */
  exec(
    path: string,
    steps: Array<{ argv: string[]; env?: Record<string, string>; allowFailure?: boolean; capture?: string }>
  ): Promise<WorkbenchExecResult>;
  readFile(path: string, relativePath: string): Promise<{ content: string; binary: boolean }>;
  readFileBase64(path: string, relativePath: string): Promise<string>;
  /**
   * Write a pasted file into `.context/attachments/` of the worktree at `path`
   * and return its relative path. Optional: an older main process does not have it.
   */
  writeAttachment?(path: string, name: string, dataBase64: string): Promise<string>;
  readConfig(path: string): Promise<WorkbenchConfig>;
  saveDetectedConfig(path: string): Promise<void>;
  listFiles(path: string): Promise<string[]>;
  terminal: {
    open(input: { workbenchId: string; path: string; kind: 'shell' | 'agent' }): Promise<string>;
    write(terminalId: string, data: string): void;
    resize(terminalId: string, cols: number, rows: number): void;
    close(terminalId: string): void;
    onData(callback: (frame: { terminalId: string; data: string } | { terminalId: string; exitCode: number }) => void): () => void;
  };
  scripts: {
    run(input: { workbenchId: string; path: string; name: string; command: string; env: Record<string, string> }): Promise<void>;
    stop(input: { workbenchId: string; name: string }): Promise<void>;
    onFrame(callback: (frame: WorkbenchScriptFrame) => void): () => void;
  };
  /** Each parsed, unsequenced event of a running turn. */
  onTurnEvent(callback: (frame: { chatId: string; turn: number; event: AgentEventDraft }) => void): () => void;
  onTurnEnd(callback: (frame: { chatId: string; turn: number } & WorkbenchTurnOutcome) => void): () => void;
  /** Absolute path of each CLI on the user's PATH, or null. */
  detectAgents(): Promise<{ claude: string | null; codex: string | null }>;
  /**
   * The native folder picker; resolves to the repository root, or null when
   * cancelled. With `expectRepo`, a folder that is not a Git checkout of
   * that GitHub repository is refused with a clear error.
   */
  pickRepoFolder(expectRepo?: string): Promise<string | null>;
  /** What this machine can run. Cached for 30 s in main; `force` bypasses the cache. */
  readiness(force?: boolean): Promise<WorkbenchLocalReadiness>;
  /** Per-machine map of `owner/name` to local checkout path. */
  repoPaths: {
    get(): Promise<Record<string, string>>;
    set(input: { repoFullName: string; path: string }): Promise<Record<string, string>>;
    remove(repoFullName: string): Promise<Record<string, string>>;
  };
  /**
   * The Claude and Codex instruction files on this machine, imports inlined,
   * for the "Your instructions" settings. Optional: an older main process
   * does not have it.
   */
  instructionFiles?(): Promise<WorkbenchInstructionCandidate[]>;
}

// ============================================================================
// Names
// ============================================================================

/**
 * Workbench names. Short, distinct, typeable, and safe as a branch name and a
 * directory name as they stand: lowercase ASCII, words joined by hyphens.
 */
export const WORKBENCH_CITY_NAMES: readonly string[] = [
  'amsterdam', 'athens', 'auckland', 'austin', 'baghdad', 'baku', 'bangkok', 'barcelona',
  'beirut', 'belgrade', 'bergen', 'berlin', 'bern', 'bilbao', 'bogota', 'bologna',
  'bordeaux', 'boston', 'bratislava', 'brisbane', 'bristol', 'bruges', 'brussels', 'bucharest',
  'budapest', 'buenos-aires', 'cairo', 'calgary', 'cape-town', 'caracas', 'cardiff', 'casablanca',
  'chicago', 'copenhagen', 'cork', 'dakar', 'dallas', 'delhi', 'denver', 'detroit',
  'doha', 'dubai', 'dublin', 'dubrovnik', 'durban', 'edinburgh', 'florence', 'frankfurt',
  'geneva', 'genoa', 'glasgow', 'granada', 'hamburg', 'hanoi', 'havana', 'helsinki',
  'hobart', 'hong-kong', 'honolulu', 'houston', 'istanbul', 'jakarta', 'jerusalem', 'kampala',
  'karachi', 'kathmandu', 'kigali', 'kingston', 'kyoto', 'lagos', 'la-paz', 'leeds',
  'lima', 'lisbon', 'liverpool', 'ljubljana', 'london', 'los-angeles', 'luanda', 'lyon',
  'madrid', 'malaga', 'manila', 'marrakesh', 'marseille', 'melbourne', 'memphis', 'mexico-city',
  'miami', 'milan', 'minsk', 'montevideo', 'montreal', 'moscow', 'mumbai', 'munich',
  'nairobi', 'nagoya', 'nantes', 'naples', 'nashville', 'new-orleans', 'new-york', 'nice',
  'osaka', 'oslo', 'ottawa', 'oxford', 'palermo', 'panama', 'paris', 'perth',
  'philadelphia', 'phoenix', 'porto', 'prague', 'quebec', 'quito', 'reykjavik', 'riga',
  'rio', 'rome', 'rotterdam', 'salvador', 'san-diego', 'san-francisco', 'santiago', 'sao-paulo',
  'sapporo', 'sarajevo', 'seattle', 'seoul', 'seville', 'shanghai', 'singapore', 'sofia',
  'stockholm', 'sydney', 'taipei', 'tallinn', 'tangier', 'tbilisi', 'tokyo', 'toronto',
  'tunis', 'turin', 'valencia', 'vancouver', 'venice', 'vienna', 'vilnius', 'warsaw',
  'wellington', 'yerevan', 'zagreb', 'zurich',
];

/**
 * A name nobody in `taken` is using.
 *
 * A free city first, picked at random so two workbenches made in the same
 * minute do not read as a sequence. Once all are taken, `city-v2`, then
 * `city-v3`, and so on: the lowest suffix that still has a free city.
 */
export function pickWorkbenchName(taken: Iterable<string>, random: () => number = Math.random): string {
  const used = new Set<string>();
  for (const name of taken) used.add(name.trim().toLowerCase());
  const pick = (candidates: string[]): string => {
    const i = Math.min(candidates.length - 1, Math.max(0, Math.floor(random() * candidates.length)));
    return candidates[i];
  };
  for (let version = 1; ; version++) {
    const candidates = WORKBENCH_CITY_NAMES.map((city) => (version === 1 ? city : `${city}-v${version}`)).filter(
      (name) => !used.has(name)
    );
    if (candidates.length > 0) return pick(candidates);
  }
}

/** Longest workbench name: the API's `^[a-z0-9][a-z0-9-]{0,62}$`. */
export const WORKBENCH_NAME_MAX = 63;

/**
 * `name` when nobody in `taken` uses it, else the lowest free `name-2`,
 * `name-3`, … The base is cut when the suffix would take the name past
 * `WORKBENCH_NAME_MAX`.
 */
export function uniqueWorkbenchName(name: string, taken: Iterable<string>): string {
  const used = new Set<string>();
  for (const t of taken) used.add(t.trim().toLowerCase());
  if (!used.has(name)) return name;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const candidate = `${name.slice(0, WORKBENCH_NAME_MAX - suffix.length).replace(/-+$/, '')}${suffix}`;
    if (!used.has(candidate)) return candidate;
  }
}

/** Longest name `workbenchNameFromTask` builds from the words, before a `-2` suffix. */
export const WORKBENCH_TASK_NAME_MAX = 24;

/**
 * Words that say nothing about the task. Verbs that do (`fix`, `add`,
 * `remove`, `update`) are kept: "fix-login-redirect" reads better than
 * "login-redirect".
 */
const TASK_NAME_STOP_WORDS = new Set([
  'a', 'an', 'the', 'to', 'and', 'or', 'but', 'of', 'in', 'into', 'on', 'onto', 'for', 'with', 'without',
  'at', 'by', 'from', 'as', 'about', 'so', 'then', 'than', 'if', 'when', 'while', 'up',
  'please', 'pls', 'plz', 'can', 'could', 'would', 'should', 'will', 'shall', 'may', 'might', 'must',
  'you', 'your', 'we', 'our', 'us', 'i', 'im', 'me', 'my', 'it', 'its', 'lets', 'let',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'am', 'do', 'does', 'did', 'make', 'get',
  'this', 'that', 'these', 'those', 'there', 'here', 'some', 'any', 'all',
  'just', 'also', 'now', 'need', 'needs', 'want', 'wants', 'try', 'help', 'hey', 'hi', 'ok', 'okay',
]);

/**
 * Words that carry no meaning for a name or a branch ("look at the login
 * redirect" is about the login redirect). `issue`, `bug`, `error` and `new`
 * stay: they say what the task is.
 */
const TASK_WEAK_WORDS = new Set([
  'look', 'looks', 'looking', 'check', 'checks', 'checking', 'see', 'seeing', 'investigate', 'take', 'have', 'has',
  'had', 'go', 'going', 'think', 'why', 'what', 'whats', 'how', 'hows', 'where', 'which', 'who',
  'thing', 'things', 'stuff', 'something', 'like', 'really', 'very', 'quick', 'quickly', 'maybe', 'actually',
  'currently', 'still', 'again',
]);

function taskNameWords(text: string): string[] {
  return text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, ' ')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .split(/[^a-z0-9]+/)
    .filter((w) => w && !TASK_NAME_STOP_WORDS.has(w) && !TASK_WEAK_WORDS.has(w));
}

/**
 * A workbench name from the user's first message: the first two or three
 * significant words as a lowercase slug, at most `WORKBENCH_TASK_NAME_MAX`
 * characters. A name in `taken` gets `-2`, `-3`, … When the text has no usable
 * word (empty, only stop words, a script with no ASCII form), it falls back to
 * a city from `pickWorkbenchName`.
 *
 * No model is asked: there is no metered key to ask with, and this runs on
 * every create.
 */
export function workbenchNameFromTask(
  text: string,
  taken: Iterable<string>,
  random: () => number = Math.random
): string {
  const used = new Set<string>();
  for (const name of taken) used.add(name.trim().toLowerCase());

  let base = '';
  for (const word of taskNameWords(text).slice(0, 3)) {
    const next = base ? `${base}-${word}` : word;
    if (next.length > WORKBENCH_TASK_NAME_MAX) {
      if (!base) base = word.slice(0, WORKBENCH_TASK_NAME_MAX);
      break;
    }
    base = next;
  }
  if (!base) return pickWorkbenchName(used, random);
  return uniqueWorkbenchName(base, used);
}

/** Longest branch slug `workbenchBranchFromTask` builds, before the prefix and a `-2` suffix. */
export const WORKBENCH_BRANCH_SLUG_MAX = 40;
const BRANCH_SLUG_WORDS = 6;
const NOT_ISSUE_KEY_PREFIXES = new Set(['UTF', 'SHA', 'ISO', 'MD', 'AES', 'RSA', 'TLS', 'HTTP', 'IPV', 'X']);

/** `pr-12`, `issue-34` and `eng-123` from the links and keys in a message, in order, once each. */
function taskReferenceTokens(text: string): string[] {
  const found: { index: number; token: string }[] = [];
  const add = (re: RegExp, build: (m: RegExpExecArray) => string | null) => {
    for (const m of text.matchAll(re)) {
      const token = build(m as RegExpExecArray);
      if (token) found.push({ index: m.index ?? 0, token });
    }
  };
  add(/\b[a-z][a-z0-9+.-]*:\/\/[^\s/]+\/[^\s]*?\/(pull|issues)\/(\d{1,7})\b/gi, (m) =>
    `${m[1].toLowerCase() === 'pull' ? 'pr' : 'issue'}-${Number(m[2])}`
  );
  add(/(?<![A-Za-z0-9])([A-Z][A-Z0-9]+)-(\d{1,6})(?![A-Za-z0-9])/g, (m) =>
    NOT_ISSUE_KEY_PREFIXES.has(m[1]) ? null : `${m[1].toLowerCase()}-${Number(m[2])}`
  );
  const seen = new Set<string>();
  return found
    .sort((a, b) => a.index - b.index)
    .map((f) => f.token)
    .filter((t) => (seen.has(t) ? false : (seen.add(t), true)));
}

/**
 * A branch slug (no workspace prefix) from the user's first message: a PR,
 * issue or Linear reference first, then up to six significant words, at most
 * `WORKBENCH_BRANCH_SLUG_MAX` characters. Null when nothing usable is left.
 * The slug holds only `a-z`, `0-9` and single hyphens, so it is a valid git
 * ref segment.
 */
export function workbenchBranchFromTask(text: string): string | null {
  const keys = taskReferenceTokens(text);
  const withoutKeys = text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, ' ')
    .replace(/(?<![A-Za-z0-9])([A-Z][A-Z0-9]+)-\d{1,6}(?![A-Za-z0-9])/g, (m, prefix: string) =>
      NOT_ISSUE_KEY_PREFIXES.has(prefix) ? m : ' '
    );
  return joinBranchSlug([...keys, ...taskNameWords(withoutKeys).slice(0, BRANCH_SLUG_WORDS)]);
}

/** Join slug words with hyphens, stopping before `WORKBENCH_BRANCH_SLUG_MAX`. A first word over it is cut. */
function joinBranchSlug(parts: string[]): string | null {
  let slug = '';
  for (const part of parts) {
    const next = slug ? `${slug}-${part}` : part;
    if (next.length > WORKBENCH_BRANCH_SLUG_MAX) {
      if (!slug) slug = part.slice(0, WORKBENCH_BRANCH_SLUG_MAX);
      break;
    }
    slug = next;
  }
  return slug || null;
}

/** `feat:`, `fix(billing):`, `refactor!:` at the start of a conventional-commit title. */
const CONVENTIONAL_PREFIX = /^[a-z]+(?:\([^)]*\))?!?:\s*/i;

/**
 * A branch slug (no workspace prefix) from a pull request title, such as
 * "fix(billing): Fix webhook retry when Stripe returns 409". The
 * conventional-commit prefix goes, then the title is read the way a first
 * message is (`workbenchBranchFromTask`): references first, filler words
 * dropped, six words and `WORKBENCH_BRANCH_SLUG_MAX` characters at most.
 * Only the first line counts. Null when no letter is left.
 */
export function branchSlugFromTitle(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const line = raw.trim().split(/\r?\n/)[0].replace(/["“”„«»`*]/g, '').trim();
  const slug = workbenchBranchFromTask(line.replace(CONVENTIONAL_PREFIX, ''));
  return slug && /[a-z]/.test(slug) ? slug : null;
}

/** A model answer this long is a reply, not a slug, and is refused rather than cut. */
const BRANCH_SUGGESTION_REFUSE_OVER = 100;
/** More words than this is a sentence, not a slug. */
const BRANCH_SUGGESTION_REFUSE_WORDS = 12;

/**
 * A branch slug (no workspace prefix) from a model's one-line answer, or null
 * when the answer is not one. Null means "keep the branch name".
 *
 * Refuses empty output, more than one line, and a reply too long to be a
 * slug. Strips quotes, backticks, markdown and a `branch:` label. A prefix the
 * model added (`tom/`, `feature/`, `refs/heads/`) is dropped, because the
 * prefix is the workspace's to choose. The rest is folded to `a-z`, `0-9` and
 * single hyphens, cut to six words and `WORKBENCH_BRANCH_SLUG_MAX` characters,
 * and must hold at least one letter.
 */
export function branchSlugFromSuggestion(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const line = raw.trim();
  if (!line || /[\r\n]/.test(line) || line.length > BRANCH_SUGGESTION_REFUSE_OVER) return null;
  let text = line
    .replace(/["“”„«»`*]/g, '')
    .replace(/^git\s+(?:checkout|switch)\s+-[bc]\s+/i, '');
  // A label such as `Branch name:` comes before the answer.
  text = text.slice(text.lastIndexOf(':') + 1);
  text = text.split('/').filter((part) => part.trim()).pop() ?? '';
  const words = text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['‘’]/g, '')
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (words.length > BRANCH_SUGGESTION_REFUSE_WORDS) return null;
  const slug = joinBranchSlug(words.slice(0, BRANCH_SLUG_WORDS));
  return slug && /[a-z]/.test(slug) ? slug : null;
}

// ============================================================================
// The next action
// ============================================================================

export type WorkbenchNextAction = 'create_pr' | 'resolve_conflicts' | 'fix_checks' | 'merge' | 'archive' | null;

export interface WorkbenchNextActionInput {
  /** Uncommitted or committed-but-not-on-base changes exist. */
  hasChanges: boolean;
  hasUnpushedCommits?: boolean;
  pr: null | {
    state: 'open' | 'merged' | 'closed';
    mergeable?: 'conflicting' | 'mergeable' | 'unknown';
    ciStatus?: 'success' | 'failure' | 'pending' | 'none';
  };
}

/** The PR fields {@link prSummaryToNextActionPr} reads, as the PR row stores them. */
export interface NextActionPrSource {
  state: string;
  /** GitHub's enum: `MERGEABLE`, `CONFLICTING`, `UNKNOWN`. */
  mergeable?: string | null;
  /** Talyn's check verdict (`PRCiStatus`). */
  ciStatus?: string | null;
}

/**
 * Talyn's PR summary mapped onto the next-action vocabulary. The one copy the
 * backend's workbench summary and the desktop header both read.
 *
 * `failing_optional` reads as green: a check GitHub does not require does not
 * block the merge. `needs_human` reads as pending: only a person can clear it,
 * so neither Merge nor Fix checks is right. A missing verdict stays absent, and
 * each caller decides what an absent verdict means.
 */
export function prSummaryToNextActionPr(pr: NextActionPrSource): NonNullable<WorkbenchNextActionInput['pr']> {
  const state = pr.state === 'merged' ? 'merged' : pr.state === 'closed' ? 'closed' : 'open';
  const mergeable =
    pr.mergeable === 'MERGEABLE' ? 'mergeable' : pr.mergeable === 'CONFLICTING' ? 'conflicting' : 'unknown';
  const ci = pr.ciStatus;
  if (ci === undefined || ci === null) return { state, mergeable };
  const ciStatus =
    ci === 'passing' || ci === 'failing_optional'
      ? 'success'
      : ci === 'failing_required'
        ? 'failure'
        : ci === 'none'
          ? 'none'
          : 'pending';
  return { state, mergeable, ciStatus };
}

/**
 * The one button the header offers, in Conductor's order: open a PR, then get
 * it mergeable, then green, then merged, then put the workbench away.
 *
 * Conflicts come BEFORE failing checks: a branch that conflicts with its base
 * reruns its checks after the conflict is fixed, so fixing the checks first is
 * work done twice. `pending` CI and `unknown` mergeability answer null — the
 * right action is to wait, and a button that says "Merge" on a PR GitHub has
 * not finished evaluating is a guess. `none` (no checks configured) counts as
 * green, or a repository without CI could never reach Merge.
 */
export function nextWorkbenchAction(input: WorkbenchNextActionInput): WorkbenchNextAction {
  const { pr } = input;
  if (!pr) return input.hasChanges || input.hasUnpushedCommits ? 'create_pr' : null;
  if (pr.state === 'merged' || pr.state === 'closed') return 'archive';
  if (pr.mergeable === 'conflicting') return 'resolve_conflicts';
  if (pr.ciStatus === 'failure') return 'fix_checks';
  if (pr.mergeable === 'unknown' || pr.ciStatus === 'pending') return null;
  if (pr.ciStatus === 'success' || pr.ciStatus === 'none' || pr.ciStatus === undefined) return 'merge';
  return null;
}

/** A session's PR link can lag the PR by a poll. Same slack as the backend's `prClose.ts`. */
const SESSION_OPENED_PR_SLACK_MS = 2 * 60_000;

/**
 * Whether a session header offers "Close pull request". Mirrors the backend's
 * rule in `services/prClose.ts`: the PR is open, and the person opened it or
 * this session opened it (the session started before the PR). A PR somebody
 * else opened is never offered, because the backend refuses it.
 */
export function canCloseSessionPullRequest(
  workbench: { createdAt: string },
  pr: { state: string; authored?: boolean; summary?: { createdAt?: string } } | null | undefined
): boolean {
  if (!pr || pr.state !== 'open') return false;
  if (pr.authored) return true;
  const prCreated = Date.parse(pr.summary?.createdAt ?? '');
  const started = Date.parse(workbench.createdAt);
  return Number.isFinite(prCreated) && Number.isFinite(started) && started <= prCreated + SESSION_OPENED_PR_SLACK_MS;
}

// ============================================================================
// Action prompts
// ============================================================================

const SANDBOX_GIT_NOTE = [
  'If you are in a Talyn sandbox, `git` and `gh` already work: their traffic goes through the ' +
    'fleet proxy, which attaches the credentials. Do not ask for a token, do not run `gh auth login`, ' +
    'and do not change the git remote URL.',
  '',
  'Signed commits are handled for you. Commit and run `git push` as normal. When the repository ' +
    'requires signed commits, the sandbox republishes your commits through GitHub, which signs them. ' +
    'Your local commit ids then change to the ids from GitHub. The files do not change. Do not say ' +
    'that the sandbox cannot sign commits. Do not force-push. Do not use `fleet-publish --move-branch`, ' +
    'unless the user asks you to replace the history of the branch.',
  '',
  'Older sandbox: if `git push` fails with `GH013` and its output does not say that the sandbox ' +
    'republished the commits, publish with `fleet-publish --branch <branch> --message "<headline>" ' +
    '--base origin/<branch>`. Then run `git fetch origin <branch>` and `git reset --hard origin/<branch>`. ' +
    'For a merge, tell the user that it needs a newer sandbox. Do not move branches.',
  '',
  'A failed push is not a finished task. Never say that the branch is pushed until `git push` or ' +
    '`fleet-publish` succeeded. If both fail, stop and say that the branch on GitHub did not change, ' +
    'with the error.',
].join('\n');

/**
 * Talyn's default wording for each prompt-driven action. `{{branch}}` and
 * `{{baseBranch}}` (and any other variable the caller passes) are filled in by
 * {@link resolveWorkbenchActionPrompt}.
 */
export const DEFAULT_WORKBENCH_ACTION_PROMPTS: Readonly<Record<WorkbenchPromptAction, string>> = {
  fix_checks: [
    'The CI checks on this branch\'s pull request are failing. Make them pass.',
    '',
    '1. Run `gh pr checks` to see which checks fail, then `gh run view <run-id> --log-failed` for the logs.',
    '2. Find the root cause of each failure. Reproduce it locally when you can (run the same test,',
    '   lint or type check).',
    '3. Fix the cause in the code. Do not skip, delete or weaken a test to make it pass, and do not',
    '   disable a lint rule, unless the check itself is wrong — and then say so.',
    '4. Commit the fix and push the current branch with `git push`.',
    '5. Reply with what failed, why, and what you changed.',
    '',
    SANDBOX_GIT_NOTE,
  ].join('\n'),
  resolve_conflicts: [
    'This branch conflicts with `{{baseBranch}}`. Resolve the conflicts.',
    '',
    '1. Run `git fetch origin {{baseBranch}}` and then `git merge origin/{{baseBranch}}`.',
    '2. For each conflicted file, read both sides and keep the intent of both changes. Do not simply',
    '   take one side.',
    '3. Run the build and the tests for the code you touched to make sure the merge result works.',
    '4. Commit the merge and push the current branch with `git push`.',
    '5. Reply with the files that conflicted and how you resolved each one.',
    '',
    'Do not rebase and do not force-push: the branch may already have reviews on it.',
    '',
    SANDBOX_GIT_NOTE,
  ].join('\n'),
  address_review: [
    'This branch\'s pull request has unresolved review comments. Address them.',
    '',
    '1. Read the unresolved review threads: `gh pr view --comments` for the conversation, and',
    '   `gh api graphql` with a `reviewThreads` query (`isResolved`, `isOutdated`, `path`, `line`,',
    '   `comments { author { login } body }`) for the inline threads. Note who wrote each one.',
    '2. Human reviewers: implement what they ask unless you have a concrete, code-backed reason not to.',
    '   Bots and automated reviewers: their comments are advice. Check each against the code and act',
    '   only when it is right. Do not widen the scope of the pull request on a bot\'s say-so.',
    '3. Where no change is right, reply on the thread and say why. Be brief and specific.',
    '4. Do not resolve any thread yourself, unless the repository\'s own convention says that the',
    '   author resolves threads. The reviewer closes a thread when they agree it is done.',
    '5. Run the checks for the code you touched. Commit the changes and push the current branch with',
    '   `git push`.',
    '6. Reply with one line per thread: what you changed, or why you changed nothing.',
    '',
    SANDBOX_GIT_NOTE,
  ].join('\n'),
  rename_branch: [
    'Give this branch a descriptive name.',
    '',
    'Read the changes on it (`git diff {{baseBranch}}...HEAD --stat` and the commit messages), then',
    'rename it with `git branch -m <new-name>`. The name: lowercase, words joined by hyphens, a',
    'conventional prefix (`feat/`, `fix/`, `chore/`), under 50 characters.',
    '',
    'If the branch was already pushed, push the new name with `git push -u origin HEAD` and delete',
    'the old remote branch with `git push origin --delete {{branch}}`, but only when no pull request',
    'is open from it.',
    '',
    'Reply with the new name only.',
    '',
    SANDBOX_GIT_NOTE,
  ].join('\n'),
};

/**
 * The prompt for an action: the workbench's override when it has a non-blank
 * one, else Talyn's default, with `{{variable}}` placeholders filled in. An
 * unknown placeholder is left as it stands rather than replaced with nothing,
 * so a typo in an override is visible in the transcript.
 */
export function resolveWorkbenchActionPrompt(
  action: WorkbenchPromptAction,
  settings: WorkbenchSettings | null | undefined,
  variables: Record<string, string> = {}
): string {
  const override = settings?.prompts?.[action];
  const template = override && override.trim() ? override : DEFAULT_WORKBENCH_ACTION_PROMPTS[action];
  return template.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(variables, key) ? variables[key] : match
  );
}

// ============================================================================
// Offered
// ============================================================================

/**
 * Whether the Workbenches surface should be drawn at all.
 *
 * Three-state, exactly `loopsOffered`: `null` means the capability answer has
 * not arrived, and drawing on that flashes the nav item in on every launch. Not
 * authorisation — every route and the terminal bridge gate independently.
 */
export function workbenchesOffered(features: { workbenches?: boolean } | null | undefined): boolean {
  return features?.workbenches === true;
}
