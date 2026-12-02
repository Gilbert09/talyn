/**
 * The files of one Antigravity CLI (agy 1.5.21) conversation on a box:
 *   ~/.gemini/antigravity-cli/conversations/<id>.db   SQLite history (also -wal; older CLIs: <id>.pb)
 *   ~/.gemini/antigravity-cli/brain/<id>/             artifacts and logs of the conversation
 * `agy --conversation <id>` reports `conversation "<id>" not found` without the first.
 * The -shm file is SQLite's shared-memory index. SQLite makes it again, so it does not travel.
 */
const SESSION_ID = /^[A-Za-z0-9_-]+$/;

/**
 * Shell lines that append the conversation's paths, relative to `/` and NUL-separated,
 * to `list` (a quoted shell word). `found` is set to 1 when a history file exists.
 * The lines set only `found`, `agy_home` and `agy_file`, so a caller's variables stay as they are.
 */
export function antigravityConversationListLines(sessionId: string, list: string): string[] {
  if (!SESSION_ID.test(sessionId)) throw new Error('Invalid agent session ID.');
  return [
    'found=',
    'agy_home="$HOME/.gemini/antigravity-cli"',
    `for agy_file in "$agy_home/conversations/${sessionId}".*; do`,
    '  case "$agy_file" in *-shm) continue ;; esac',
    `  if [ -f "$agy_file" ]; then printf '%s\\0' "\${agy_file#/}" >> ${list}; found=1; fi`,
    'done',
    `if [ -n "$found" ] && [ -d "$agy_home/brain/${sessionId}" ]; then printf '%s\\0' "\${agy_home#/}/brain/${sessionId}" >> ${list}; fi`,
  ];
}
