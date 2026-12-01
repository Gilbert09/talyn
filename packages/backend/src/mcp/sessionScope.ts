/**
 * Which tools a caller may list and call.
 *
 * A session's own token (`talyn_mcs_`, the `talyn` server in a session sandbox)
 * gets every tool, the same as its owner's token. The tools still guard calls
 * on the session itself (archive at the end of the turn, the spawn-depth limit
 * and so on). MCP token, credential and sign-in tools are not exposed to any
 * token (see `tools/index.ts`).
 */

/** Tools that act on the calling session itself: a person's own token has no session, so it does not get them. */
export const SESSION_ONLY_TOOLS: ReadonlySet<string> = new Set(['talyn_ask_user']);

export function toolAllowedForCaller(name: string, session: unknown): boolean {
  return Boolean(session) || !SESSION_ONLY_TOOLS.has(name);
}
