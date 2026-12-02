import { createHash, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { and, asc, eq, sql } from 'drizzle-orm';
import { shellQuote } from '@talyn/shared';
import { getPoolDbClient, runWithoutScope } from '../../db/client.js';
import { workbenchAgentBackups as backups, workbenchChats as chats, workbenches } from '../../db/schema.js';
import { debugBus } from '../debugBus.js';
import { antigravityConversationListLines } from './antigravityConversation.js';
import { boxSessionPath, MAX_IMPORTED_SESSION_BYTES } from './claudeImport.js';
import { shellPath, writeSandboxFiles } from './sandboxFiles.js';
import { fleetClientFor, repoDirFor, runCapture } from './sandboxRuntime.js';
import { isWorkbenchDraining } from './ownership.js';
import { getChat, getWorkbench, type ChatRow, type WorkbenchRow } from './store.js';

/** The locate script exits with this code when the conversation file does not exist. */
export const BACKUP_FILE_MISSING_EXIT = 44;
/** The longest retry delay. A sleeping box waits this long before the next look. */
const MAX_RETRY_MS = 3_600_000;

class BackupFileMissingError extends Error {
  constructor() { super('The agent conversation file does not exist.'); }
}

const gunzipAsync = promisify(gunzip);
export const BACKUP_CHUNK_BYTES = 2 * 1024 * 1024;
const active = new Map<string, Promise<boolean>>();
const rerun = new Set<string>();
const scheduled = new Set<Promise<void>>();
const execOptions = { cwd: '/', env: { TMPDIR: '/dev/shm' }, quiet: true, timeoutMs: 30_000, diskRecovery: false } as const;

export const BACKUP_METADATA_COLUMNS = {
  seq: backups.seq,
  startOffset: backups.startOffset,
  byteLen: backups.byteLen,
  sha256: backups.sha256,
  agent: backups.agent,
} as const;

const BACKUP_TOTAL_COLUMNS = {
  bytes: sql<number>`coalesce(sum(${backups.byteLen}), 0)`.mapWith(Number),
  nextSeq: sql<number>`coalesce(max(${backups.seq}), -1) + 1`.mapWith(Number),
} as const;

export function backupTotalsQuery(chatId: string, sessionId: string) {
  return getPoolDbClient().select(BACKUP_TOTAL_COLUMNS).from(backups)
    .where(and(eq(backups.chatId, chatId), eq(backups.sessionId, sessionId)));
}

function report(chat: ChatRow, action: string, summary: string, error?: unknown): void {
  debugBus.recordEvent({ service: 'workbench', action, summary, workspaceId: chat.workspaceId,
    ok: false, error, meta: { chatId: chat.id } });
}

/** No turn waits for this work or inherits its errors. */
export function scheduleAgentBackup(chatId: string): void {
  const job = runWithoutScope(async () => { await runPendingBackup(chatId); }).catch((error) => {
    debugBus.recordEvent({ service: 'workbench', action: 'agent_backup_failed',
      summary: 'The agent memory backup failed.', ok: false, error, meta: { chatId } });
  }).finally(() => scheduled.delete(job));
  scheduled.add(job);
}

export async function settleAgentBackupsForTests(): Promise<void> {
  await Promise.allSettled([...scheduled, ...active.values()]);
}

export function backupAgentSession(chatId: string): Promise<boolean> {
  const pending = active.get(chatId);
  if (pending) {
    rerun.add(chatId);
    return pending;
  }
  const work = (async () => {
    let complete = false;
    do {
      rerun.delete(chatId);
      complete = await backupSession(chatId);
    } while (rerun.has(chatId));
    return complete;
  })().finally(() => {
    active.delete(chatId);
    rerun.delete(chatId);
  });
  active.set(chatId, work);
  return work;
}

/**
 * Where a box keeps the Antigravity snapshot while its chunks upload. A disk path:
 * /dev/shm is a quarter of the memory, and the history can be larger.
 */
function antigravitySnapshotPath(sessionId: string): string {
  return `$HOME/.cache/talyn/agent-backups/${sessionId}.tgz`;
}

/**
 * Antigravity keeps its history in SQLite, which changes in place. So the backup
 * packs the conversation's files into one archive and stores all of it again
 * when the archive digest changes. The digest is the third output line.
 */
function antigravityLocateScript(id: string): string {
  const snapshot = antigravitySnapshotPath(id);
  return [
    'set -eo pipefail',
    `f="${snapshot}"`,
    'mkdir -p "$(dirname "$f")"',
    'list=$(mktemp /dev/shm/talyn-backup-list.XXXXXX)',
    'trap \'rm -f "$list" "$f.part"\' EXIT',
    ...antigravityConversationListLines(id, '"$list"'),
    `[ -n "$found" ] || exit ${BACKUP_FILE_MISSING_EXIT}`,
    // Without the gzip time stamp, the same files give the same digest.
    'tar -C / -cf - --null -T "$list" | gzip -n > "$f.part"',
    'mv -f "$f.part" "$f"',
    'printf "%s\\n" "$f"',
    'stat -c %s -- "$f"',
    'sha256sum "$f" | cut -d " " -f 1',
  ].join('\n');
}

/** Find Codex's rollout under its configured home, as the move export does. */
export function backupLocateScript(wb: WorkbenchRow, chat: ChatRow): string {
  const id = chat.agentSessionId!;
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('Invalid agent session ID.');
  if (chat.agent === 'antigravity') return antigravityLocateScript(id);
  const locate = chat.agent === 'codex'
    ? `f=$(find "\${CODEX_HOME:-$HOME/.codex}/sessions" -type f -name ${shellQuote(`*${id}*.jsonl`)} -print -quit)`
    : `f=${shellPath(boxSessionPath(repoDirFor(wb), id))}`;
  return ['set -e', locate, `[ -f "$f" ] || exit ${BACKUP_FILE_MISSING_EXIT}`, 'printf "%s\\n" "$f"', 'stat -c %s -- "$f"'].join('\n');
}

export function backupReadScript(path: string, offset: number, length: number): string {
  return [
    'set -e',
    'part=$(mktemp /dev/shm/talyn-backup.XXXXXX)',
    'trap \'rm -f "$part"\' EXIT',
    `tail -c +${offset + 1} -- ${shellQuote(path)} | head -c ${length} > "$part"`,
    `test "$(stat -c %s -- "$part")" -eq ${length}`,
    'sha256sum "$part" | cut -d " " -f 1',
    'gzip -c "$part" | base64',
  ].join('\n');
}

export async function verifyBackupChunk(data: Buffer, length: number, sha256: string): Promise<Buffer> {
  if (length <= 0 || length > BACKUP_CHUNK_BYTES) throw new Error('Invalid backup chunk size.');
  const raw = await gunzipAsync(data, { maxOutputLength: BACKUP_CHUNK_BYTES });
  if (raw.length !== length || createHash('sha256').update(raw).digest('hex') !== sha256) {
    throw new Error('The agent memory checksum does not match.');
  }
  return raw;
}

async function backupSession(chatId: string): Promise<boolean> {
  const chat = await getChat(chatId);
  const wb = chat ? await getWorkbench(chat.workbenchId) : null;
  if (!chat?.agentSessionId || !wb?.sandboxId || wb.runtime !== 'sandbox' || wb.status !== 'ready') return false;
  const db = getPoolDbClient();
  const sessionId = chat.agentSessionId;
  const where = and(eq(backups.chatId, chatId), eq(backups.sessionId, sessionId));
  const currentBox = sql`exists (select 1 from ${workbenches} where ${workbenches.id} = ${wb.id}
    and ${workbenches.sandboxId} = ${wb.sandboxId} and ${workbenches.status} = 'ready')`;
  const located = await runCapture(wb, backupLocateScript(wb, chat), execOptions);
  if (located.exitCode === BACKUP_FILE_MISSING_EXIT) throw new BackupFileMissingError();
  if (located.exitCode !== 0 || located.truncated) throw new Error('Cannot locate the agent conversation.');
  const [path, sizeText, digestText] = located.stdout.trim().split('\n');
  const size = Number(sizeText);
  if (!path?.startsWith('/') || !/^\d+$/.test(sizeText ?? '') || !Number.isSafeInteger(size)) {
    throw new Error('Invalid conversation file size or path.');
  }
  // A snapshot changes in place, so it is never appended to: a new digest stores it all again.
  const snapshot = chat.agent === 'antigravity';
  if (snapshot && !/^[0-9a-f]{64}$/.test(digestText ?? '')) throw new Error('Invalid conversation snapshot digest.');
  let offset = 0;
  let seq = 0;
  const generation = randomUUID();
  const metadata = { sessionId, path, byteLen: size, generation, capped: size > MAX_IMPORTED_SESSION_BYTES,
    ...(snapshot ? { sha256: digestText } : {}) };
  try {
    let unchanged = false;
    const prepared = await db.transaction(async (tx) => {
      const [current] = await tx.select({ sessionId: chats.agentSessionId, backup: chats.agentBackup })
        .from(chats).where(and(eq(chats.id, chatId), currentBox)).for('update');
      if (current?.sessionId !== sessionId || (metadata.capped && current.backup?.capped)) return false;
      const [totals] = await tx.select(BACKUP_TOTAL_COLUMNS).from(backups).where(where);
      if (snapshot && current.backup?.sha256 === metadata.sha256 && current.backup?.byteLen === size && totals.bytes === size) {
        unchanged = true;
        return false;
      }
      offset = totals.bytes;
      seq = totals.nextSeq;
      if (snapshot || size < offset || (current.backup && current.backup.path !== path)) {
        await tx.delete(backups).where(where);
        offset = 0;
        seq = 0;
      }
      await tx.update(chats).set({ agentBackup: metadata }).where(eq(chats.id, chatId));
      return true;
    });
    if (!prepared) return metadata.capped || unchanged;
    if (metadata.capped) {
      report(chat, 'agent_backup_limit', 'The conversation exceeds the 256 MiB backup limit. Backup stopped.');
      return true;
    }
    // Each write checks its generation. No database lock stays open during box I/O.
    const deadline = Date.now() + 4 * 60_000;
    while (offset < size) {
      if (Date.now() >= deadline) throw new Error('The agent memory backup timed out.');
      const length = Math.min(BACKUP_CHUNK_BYTES, size - offset);
      const result = await runCapture(wb, backupReadScript(path, offset, length), execOptions);
      if (result.exitCode !== 0 || result.truncated) throw new Error('Cannot read the complete backup chunk.');
      const newline = result.stdout.indexOf('\n');
      const sha256 = result.stdout.slice(0, newline).trim();
      const data = Buffer.from(result.stdout.slice(newline + 1), 'base64');
      await verifyBackupChunk(data, length, sha256);
      const inserted = await db.transaction(async (tx) => {
        const [current] = await tx.select({ sessionId: chats.agentSessionId, backup: chats.agentBackup })
          .from(chats).where(and(eq(chats.id, chatId), currentBox)).for('update');
        if (current?.sessionId !== sessionId || current.backup?.generation !== generation) return false;
        await tx.insert(backups).values({ chatId, sessionId, agent: chat.agent, seq, startOffset: offset,
          data, byteLen: length, sha256 });
        return true;
      });
      if (!inserted) return false;
      offset += length;
      seq++;
    }
    return true;
  } finally {
    // The snapshot only feeds this upload. The next backup makes it again.
    if (snapshot) await runCapture(wb, `rm -f -- ${shellQuote(path)}`, execOptions).catch(() => undefined);
  }
}

/** Restore one chat at a time. Only this path fetches compressed bytes. */
export async function restoreAgentSession(wb: WorkbenchRow, chat: ChatRow): Promise<boolean> {
  if (!chat.agentSessionId) return false;
  const db = getPoolDbClient();
  const [state] = await db.select({ backup: chats.agentBackup }).from(chats).where(eq(chats.id, chat.id));
  const metadata = state?.backup;
  if (!metadata || metadata.capped || metadata.sessionId !== chat.agentSessionId || metadata.byteLen <= 0) return false;
  if (metadata.byteLen > MAX_IMPORTED_SESSION_BYTES || !metadata.path.startsWith('/') || metadata.path.includes('\0')) return false;
  const where = and(eq(backups.chatId, chat.id), eq(backups.sessionId, chat.agentSessionId));
  const [{ bytes }] = await backupTotalsQuery(chat.id, chat.agentSessionId);
  if (bytes !== metadata.byteLen) return false;
  const staging = `/dev/shm/talyn-memory-${randomUUID()}`;
  let offset = 0;
  let seq = 0;
  try {
    while (offset < bytes) {
      const [chunk] = await db.select({ ...BACKUP_METADATA_COLUMNS, data: backups.data }).from(backups)
        .where(and(where, eq(backups.seq, seq))).orderBy(asc(backups.seq)).limit(1);
      if (!chunk || chunk.startOffset !== offset || chunk.agent !== chat.agent) throw new Error('Incomplete agent memory backup.');
      const raw = await verifyBackupChunk(chunk.data, chunk.byteLen, chunk.sha256);
      await writeSandboxFiles(wb, [{ path: `${staging}/part`, base64: raw.toString('base64') }], {
        before: offset === 0 ? `mkdir -p ${shellQuote(staging)} && : > ${shellQuote(`${staging}/session`)}` : undefined,
        after: `cat ${shellQuote(`${staging}/part`)} >> ${shellQuote(`${staging}/session`)} && rm -f ${shellQuote(`${staging}/part`)}`,
        diskRecovery: false,
        env: { TMPDIR: '/dev/shm' },
      });
      offset += chunk.byteLen;
      seq++;
    }
    if (offset !== bytes) throw new Error('Invalid restored conversation size.');
    const result = await runCapture(wb, installScript(wb, chat.agent, chat.agentSessionId, metadata.path, `${staging}/session`), execOptions);
    if (result.exitCode !== 0) throw new Error('Cannot install the restored conversation.');
    return true;
  } catch (error) {
    report(chat, 'agent_restore_failed', 'The agent memory could not be restored.', error);
    return false;
  } finally {
    await runCapture(wb, `rm -rf -- ${shellQuote(staging)}`, execOptions).catch(() => undefined);
  }
}

/** Put the restored bytes where the agent reads them. */
export function installScript(wb: WorkbenchRow, agent: ChatRow['agent'], sessionId: string, path: string, staged: string): string {
  if (agent === 'antigravity') {
    // The archive holds paths relative to / under the agent's home, as the backup packed them.
    return `set -e\ntar -xzf ${shellQuote(staged)} -C / --no-same-owner`;
  }
  const target = agent === 'codex' ? shellQuote(path) : shellPath(boxSessionPath(repoDirFor(wb), sessionId));
  return `set -e\nmkdir -p "$(dirname ${target})"\ncp ${shellQuote(staged)} ${target}`;
}

interface BackupClaim { id: string; session_id: string; turn_count: number; backup_failures: number; backup_token: string }

export async function claimPendingBackup(chatId?: string): Promise<BackupClaim | null> {
  const result = await getPoolDbClient().execute(sql`
    WITH candidate AS (
      SELECT c.id FROM workbench_chats c JOIN workbenches w ON w.id = c.workbench_id
      WHERE c.agent_backup_pending AND c.status <> 'running' AND c.agent_session_id IS NOT NULL
        AND w.status = 'ready' AND w.sandbox_id IS NOT NULL
        AND (c.backup_lease_until IS NULL OR c.backup_lease_until < now())
        AND (c.backup_retry_at IS NULL OR c.backup_retry_at <= now())
        AND (${chatId ?? null}::text IS NULL OR c.id = ${chatId ?? null})
      ORDER BY c.updated_at, c.id FOR UPDATE OF c SKIP LOCKED LIMIT 1
    )
    UPDATE workbench_chats c SET backup_token = ${randomUUID()}, backup_lease_until = now() + interval '5 minutes'
    FROM candidate WHERE c.id = candidate.id
    RETURNING c.id, c.agent_session_id AS session_id, c.turn_count, c.backup_failures, c.backup_token
  `);
  return (Array.isArray(result) ? result : (result as { rows: BackupClaim[] }).rows)[0] as BackupClaim ?? null;
}

/** Ask the fleet without waking the box. Any doubt returns false, so the backup runs as before. */
async function boxIsAsleep(chatId: string): Promise<boolean> {
  try {
    const chat = await getChat(chatId);
    const wb = chat ? await getWorkbench(chat.workbenchId) : null;
    if (!wb?.sandboxId || wb.runtime !== 'sandbox') return false;
    const { sandbox, terminal, retired } = await (await fleetClientFor(wb.workspaceId, wb.fleetHost)).getSandbox(wb.sandboxId);
    return !terminal && !retired && sandbox?.status === 'suspended';
  } catch {
    return false;
  }
}

async function runPendingBackup(chatId?: string): Promise<boolean> {
  const claim = await claimPendingBackup(chatId);
  if (!claim) return false;
  const db = getPoolDbClient();
  const owned = and(eq(chats.id, claim.id), eq(chats.backupToken, claim.backup_token));
  if (await boxIsAsleep(claim.id)) {
    // An exec wakes the box and costs a memory snapshot. The next turn or sweep after wake runs the backup.
    await db.update(chats).set({ backupToken: null, backupLeaseUntil: null,
      backupRetryAt: new Date(Date.now() + MAX_RETRY_MS) }).where(owned);
    return true;
  }
  try {
    if (!(await backupAgentSession(claim.id))) throw new Error('The agent backup is not complete.');
    await db.update(chats).set({
      agentBackupPending: sql`CASE WHEN ${chats.turnCount} = ${claim.turn_count}
        AND ${chats.agentSessionId} = ${claim.session_id} AND ${chats.status} <> 'running'
        THEN false ELSE ${chats.agentBackupPending} END`,
      backupToken: null, backupLeaseUntil: null, backupRetryAt: null, backupFailures: 0,
    }).where(owned);
  } catch (error) {
    if (error instanceof BackupFileMissingError) {
      // The file cannot return without a new turn, and a new turn sets the flag again.
      await db.update(chats).set({
        agentBackupPending: sql`CASE WHEN ${chats.turnCount} = ${claim.turn_count}
          AND ${chats.agentSessionId} = ${claim.session_id} THEN false ELSE ${chats.agentBackupPending} END`,
        backupToken: null, backupLeaseUntil: null, backupRetryAt: null, backupFailures: 0,
      }).where(owned);
      debugBus.recordEvent({ service: 'workbench', action: 'agent_backup_missing',
        summary: 'The agent conversation file is missing. Backup stopped.', ok: false, error,
        meta: { chatId: claim.id } });
      return true;
    }
    await db.update(chats).set({ backupToken: null, backupLeaseUntil: null,
      backupFailures: claim.backup_failures + 1,
      backupRetryAt: new Date(Date.now() + Math.min(60_000 * 2 ** Math.min(claim.backup_failures, 6), MAX_RETRY_MS)),
    }).where(owned);
    debugBus.recordEvent({ service: 'workbench', action: 'agent_backup_retry',
      summary: 'The agent backup will retry.', ok: false, error });
  }
  return true;
}

/** Each claim covers one backup. Failed rows wait while other rows continue. */
export async function sweepAgentBackups(): Promise<void> {
  for (let i = 0; i < 20 && !isWorkbenchDraining(); i++) {
    if (!(await runPendingBackup())) break;
  }
}
