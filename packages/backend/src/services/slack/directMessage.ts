import { slackScopeGrants } from '@talyn/shared';
import { desc, eq, inArray } from 'drizzle-orm';
import { getPoolDbClient } from '../../db/client.js';
import { checkSharedRateLimit, type RateLimitStore } from '../../middleware/publicRateLimit.js';
import { slackInstallations, slackUserLinks } from '../../db/schema.js';
import { sessionLaunchUrl } from '../webApp.js';
import { isSlackRateLimited, SlackApiError } from './api.js';
import { SlackSessionReplyError } from './sessionReply.js';
import { firstWorkspaceOf } from './store.js';
import { callSlackAsBot, isDeadSlackTokenCode } from './tokens.js';

/** Slack truncates `text` after 40,000 characters. The limit covers the converted text, the header and the session link. */
export const SLACK_DM_MAX_CHARS = 40_000;

/** DMs one session may send in {@link SLACK_DM_WINDOW_MS}. A daily loop sends one. */
export const SLACK_DM_LIMIT = 10;
export const SLACK_DM_WINDOW_MS = 60 * 60_000;

let limitStoreForTests: RateLimitStore | undefined;

/** Tests: count DMs in this store instead of the shared one. */
export function setSlackDmLimitStoreForTests(store: RateLimitStore | undefined): void {
  limitStoreForTests = store;
}

export interface SlackDmTarget {
  /** The Talyn user who gets the DM: always the caller, never someone else. */
  userId: string;
  /** The session that sends it. The DM links to it, and its workspace picks the Slack team. */
  workbenchId: string;
  workspaceId: string;
  /** The session's title as the person sees it, shown in the DM's header line. */
  sessionName: string;
}

interface Candidate {
  teamId: string;
  slackUserId: string;
}

type InstallRow = { teamId: string; scope: string | null; tokenError: string | null; hasToken: boolean };

/**
 * Slack's control characters. Escaped so the text shows as plain text: it
 * cannot add a disguised `<url|label>` link (for example a fake "Open session
 * in Talyn"), a mention or a broadcast. Bold, italics and code still work, and
 * Slack still links a bare URL. {@link slackAgentText} adds the only links
 * that the agent's text can have.
 */
export function escapeSlackText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Inline code (`...`) and fenced code blocks (```...```). Links in them stay as text. */
const SLACK_CODE = /```[\s\S]*?```|`[^`\n]+`/g;

/** A markdown link `[label](url)`. The URL can hold one level of balanced parentheses. */
const MARKDOWN_LINK = /\[([^[\]\n]+)\]\(((?:[^\s()]|\([^\s()]*\))+)\)/g;

/**
 * A markdown link as a Slack link `<url|label (host)>`, or null when the URL
 * is not an absolute http or https URL. The host comes from the parsed URL
 * and always shows, so a label cannot hide where the link goes. The URL is
 * the parsed `href` with `&` escaped and `|`, `<` and `>` percent-encoded, so
 * it cannot end the link early.
 */
function slackLink(label: string, rawUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname) return null;
  const host = url.hostname.replace(/^www\./i, '');
  const href = url.href
    .replace(/\|/g, '%7C')
    .replace(/</g, '%3C')
    .replace(/>/g, '%3E')
    .replace(/&/g, '&amp;');
  const text = escapeSlackText(label.replace(/\|/g, '')).trim();
  return `<${href}|${text ? `${text} (${host})` : host}>`;
}

/** Plain text (no code) with each valid markdown link as a Slack link and the rest escaped. */
function convertMarkdownLinks(text: string): string {
  let out = '';
  let last = 0;
  for (const match of text.matchAll(MARKDOWN_LINK)) {
    const link = slackLink(match[1], match[2]);
    if (link === null) continue;
    out += escapeSlackText(text.slice(last, match.index)) + link;
    last = match.index + match[0].length;
  }
  return out + escapeSlackText(text.slice(last));
}

/**
 * The agent's text in Slack's format. All text is escaped as in
 * {@link escapeSlackText}, so the agent cannot add a raw `<...>` link, a
 * mention or a broadcast. The one exception: a markdown link
 * `[label](https://url)` outside code becomes a Slack link that shows the host
 * after the label. A link that is not http or https, or that does not parse,
 * stays as escaped text.
 */
export function slackAgentText(text: string): string {
  let out = '';
  let last = 0;
  for (const match of text.matchAll(SLACK_CODE)) {
    out += convertMarkdownLinks(text.slice(last, match.index)) + escapeSlackText(match[0]);
    last = match.index + match[0].length;
  }
  return out + convertMarkdownLinks(text.slice(last));
}

/**
 * The caller's Slack identities to try, best first, newest first. When some
 * links route to the session's workspace (a null workspace means the user's
 * first workspace), only those: the DM must not move to a Slack team that
 * belongs to another workspace because one team failed. A user with no link
 * for this workspace gets their other links.
 */
async function candidatesFor(target: SlackDmTarget): Promise<Candidate[]> {
  const links = await getPoolDbClient()
    .select({ teamId: slackUserLinks.teamId, slackUserId: slackUserLinks.slackUserId, workspaceId: slackUserLinks.workspaceId })
    .from(slackUserLinks)
    .where(eq(slackUserLinks.userId, target.userId))
    .orderBy(desc(slackUserLinks.updatedAt), desc(slackUserLinks.id));
  const firstWorkspace = links.some((l) => l.workspaceId === null) ? await firstWorkspaceOf(target.userId) : null;
  const routesHere = (workspaceId: string | null) => (workspaceId ?? firstWorkspace) === target.workspaceId;
  const here = links.filter((l) => routesHere(l.workspaceId));
  return (here.length > 0 ? here : links).map(({ teamId, slackUserId }) => ({ teamId, slackUserId }));
}

async function installsOf(teamIds: string[]): Promise<Map<string, InstallRow>> {
  const rows = await getPoolDbClient()
    .select({
      teamId: slackInstallations.teamId,
      scope: slackInstallations.scope,
      tokenError: slackInstallations.tokenError,
      accessTokenEnc: slackInstallations.accessTokenEnc,
    })
    .from(slackInstallations)
    .where(inArray(slackInstallations.teamId, teamIds));
  return new Map(
    rows.map((r) => [r.teamId, { teamId: r.teamId, scope: r.scope, tokenError: r.tokenError, hasToken: r.accessTokenEnc !== null }])
  );
}

/** Why Talyn cannot DM in this team, or null when it can. */
function refusalFor(install: InstallRow | undefined): SlackSessionReplyError | null {
  if (!install) {
    return new SlackSessionReplyError('slack_not_installed', 409, 'Talyn is no longer installed in your Slack team. Install the Slack app again.');
  }
  if (install.tokenError || !install.hasToken) {
    return new SlackSessionReplyError('slack_not_installed', 409, 'Talyn has no usable Slack token for your team. Install the Slack app again.');
  }
  if (!slackScopeGrants(install.scope, 'chat:write')) {
    return new SlackSessionReplyError('slack_scope_missing', 409, 'The Slack app is missing chat:write. Install the Slack app again to grant it.');
  }
  return null;
}

/**
 * The DM body. The header says that an agent wrote the text, and the text is
 * a quote, so the owner can tell it from a message by Talyn itself: injected
 * text in a session can make the agent write a phishing line. The text goes
 * through {@link slackAgentText}: the only links it can have show their host.
 * The caller checks the length of this full body, after the conversion, so
 * Talyn refuses a long DM and never cuts one (a cut could break a link).
 */
export function slackDmBody(target: SlackDmTarget, text: string): string {
  const name = escapeSlackText(target.sessionName.trim() || 'session');
  const quoted = slackAgentText(text)
    .split('\n')
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n');
  return `An agent in your Talyn session *${name}* wrote this message:\n${quoted}\n<${sessionLaunchUrl(target.workbenchId)}|Open session in Talyn>`;
}

/** Slack errors that concern one team or one link. Talyn then tries the next linked team. */
const TEAM_ERRORS = new Set(['missing_scope', 'no_bot_token', 'messages_tab_disabled', 'channel_not_found', 'user_not_found']);

/** Slack errors that are temporary. Slack may have posted the message all the same. */
const TRANSIENT_ERRORS = new Set(['internal_error', 'fatal_error', 'service_unavailable', 'request_timeout']);
const MAYBE_SENT = 'The DM may have been sent. Look in Slack before you retry, so it does not arrive twice.';

function dmFailure(err: unknown): { error: unknown; tryNextTeam: boolean } {
  if (isSlackRateLimited(err)) {
    const retryAfterSeconds = Math.ceil((err.retryAfterMs ?? 60_000) / 1000);
    return {
      error: new SlackSessionReplyError('slack_rate_limited', 429, `Slack is rate limiting Talyn. Retry in ${retryAfterSeconds} seconds.`, retryAfterSeconds),
      tryNextTeam: false,
    };
  }
  if (!(err instanceof SlackApiError)) {
    // callSlack throws a plain Error on its timeout and a TypeError when the request could not be sent.
    if (err instanceof Error && /timed out/.test(err.message)) {
      return { error: new SlackSessionReplyError('slack_unavailable', 504, `Slack did not answer in time. ${MAYBE_SENT}`, 60), tryNextTeam: false };
    }
    if (err instanceof TypeError) {
      return { error: new SlackSessionReplyError('slack_unavailable', 503, 'Talyn could not reach Slack. Retry in a minute.', 60), tryNextTeam: false };
    }
    return { error: err, tryNextTeam: false };
  }
  if ((err.status ?? 0) >= 500 || TRANSIENT_ERRORS.has(err.code)) {
    const retryAfterSeconds = Math.ceil((err.retryAfterMs ?? 60_000) / 1000);
    return { error: new SlackSessionReplyError('slack_unavailable', 503, `Slack had a temporary problem (${err.code}). ${MAYBE_SENT}`, retryAfterSeconds), tryNextTeam: false };
  }
  const tryNextTeam = TEAM_ERRORS.has(err.code) || isDeadSlackTokenCode(err.code);
  if (err.code === 'missing_scope') {
    return { error: new SlackSessionReplyError('slack_scope_missing', 409, `The Slack app is missing ${err.needed ?? 'chat:write'}. Install the Slack app again to grant it.`), tryNextTeam };
  }
  if (err.code === 'no_bot_token' || isDeadSlackTokenCode(err.code)) {
    return { error: new SlackSessionReplyError('slack_not_installed', 409, 'Talyn has no usable Slack token for your team. Install the Slack app again.'), tryNextTeam };
  }
  if (err.code === 'messages_tab_disabled') {
    return { error: new SlackSessionReplyError('slack_dm_disabled', 409, 'The Talyn Slack app cannot send DMs: its App Home Messages tab is off.'), tryNextTeam };
  }
  if (err.code === 'channel_not_found' || err.code === 'user_not_found') {
    return { error: new SlackSessionReplyError('slack_user_not_found', 409, 'Slack cannot find your linked Slack account in that team. Link Slack again in Talyn settings.'), tryNextTeam };
  }
  return { error: new SlackSessionReplyError('slack_error', 502, `Slack refused the DM: ${err.code}.`), tryNextTeam };
}

/**
 * DM the caller in Slack as the Talyn bot, with a link back to the session.
 * For scheduled loops and other sessions that must tell their owner something
 * outside Talyn. The recipient is the caller's own linked Slack account, so a
 * prompt cannot make the bot message another person.
 */
export async function sendSessionSlackDm(
  target: SlackDmTarget,
  text: string
): Promise<{ teamId: string; channelId: string; ts: string }> {
  if (typeof text !== 'string' || !text.trim()) {
    throw new SlackSessionReplyError('invalid_text', 400, 'text must contain a message.');
  }
  const body = slackDmBody(target, text);
  if (body.length > SLACK_DM_MAX_CHARS) {
    throw new SlackSessionReplyError(
      'invalid_text',
      400,
      `The DM must be ${SLACK_DM_MAX_CHARS.toLocaleString('en-US')} characters or fewer, with the header and session link that Talyn adds. This one is ${body.length.toLocaleString('en-US')}.`
    );
  }

  const decision = await checkSharedRateLimit(`slack_dm:${target.workbenchId}`, SLACK_DM_LIMIT, SLACK_DM_WINDOW_MS, limitStoreForTests);
  if (!decision.allowed) {
    throw new SlackSessionReplyError(
      'slack_dm_limit',
      429,
      `This session has sent ${SLACK_DM_LIMIT} Slack DMs in the last hour. Retry in ${decision.resetSeconds} seconds.`,
      decision.resetSeconds
    );
  }

  const candidates = await candidatesFor(target);
  if (candidates.length === 0) {
    throw new SlackSessionReplyError(
      'slack_not_linked',
      409,
      'Your Talyn account has no linked Slack account. Link Slack in Talyn settings first.'
    );
  }
  // Try the links in order. A problem with one team moves on to the next;
  // when no team works, report the problem with the best link.
  const installs = await installsOf([...new Set(candidates.map((c) => c.teamId))]);
  let firstError: unknown = null;
  for (const link of candidates) {
    const refusal = refusalFor(installs.get(link.teamId));
    if (refusal) {
      firstError ??= refusal;
      continue;
    }
    try {
      // A user id as the channel posts in the bot's DM with that person (the app's Messages tab).
      const response = await callSlackAsBot<{ ts?: string; channel?: string }>(link.teamId, 'chat.postMessage', {
        channel: link.slackUserId,
        text: body,
        // No previews: Slack would fetch a URL from the agent's text from its own
        // servers, which sends data out of a session that has no internet access.
        unfurl_links: 'false',
        unfurl_media: 'false',
      });
      if (!response.ts) throw new SlackSessionReplyError('slack_error', 502, 'Slack did not return a message timestamp.');
      return { teamId: link.teamId, channelId: response.channel ?? link.slackUserId, ts: response.ts };
    } catch (err) {
      const failure = dmFailure(err);
      if (!failure.tryNextTeam) throw failure.error;
      firstError ??= failure.error;
    }
  }
  throw firstError;
}
