import { slackScopeGrants } from '@talyn/shared';
import { desc, eq, inArray } from 'drizzle-orm';
import { getPoolDbClient } from '../../db/client.js';
import { slackInstallations, slackUserLinks } from '../../db/schema.js';
import { sessionLaunchUrl } from '../webApp.js';
import { isSlackRateLimited, SlackApiError } from './api.js';
import { SlackSessionReplyError } from './sessionReply.js';
import { firstWorkspaceOf } from './store.js';
import { callSlackAsBot, isDeadSlackTokenError } from './tokens.js';

/** Slack truncates `text` after 40,000 characters. The limit covers the escaped text and the session link. */
export const SLACK_DM_MAX_CHARS = 40_000;

export interface SlackDmTarget {
  /** The Talyn user who gets the DM: always the caller, never someone else. */
  userId: string;
  /** The session that sends it. The DM links to it, and its workspace picks the Slack team. */
  workbenchId: string;
  workspaceId: string;
}

interface Candidate {
  teamId: string;
  slackUserId: string;
}

type InstallRow = { teamId: string; scope: string | null; tokenError: string | null; hasToken: boolean };

/**
 * Slack's control characters. Escaped so the agent's text shows as plain
 * text: it cannot add a disguised `<url|label>` link (for example a fake
 * "Open session in Talyn"), a mention or a broadcast. Bold, italics and code
 * still work, and Slack still links a bare URL.
 */
export function escapeSlackText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * The caller's Slack identities, best first. The links that route to the
 * session's workspace come first (a null workspace means the user's first
 * workspace), then the others. Newest first in each group.
 */
async function candidatesFor(target: SlackDmTarget): Promise<Candidate[]> {
  const links = await getPoolDbClient()
    .select({ teamId: slackUserLinks.teamId, slackUserId: slackUserLinks.slackUserId, workspaceId: slackUserLinks.workspaceId })
    .from(slackUserLinks)
    .where(eq(slackUserLinks.userId, target.userId))
    .orderBy(desc(slackUserLinks.updatedAt), desc(slackUserLinks.id));
  const firstWorkspace = links.some((l) => l.workspaceId === null) ? await firstWorkspaceOf(target.userId) : null;
  const routesHere = (workspaceId: string | null) => (workspaceId ?? firstWorkspace) === target.workspaceId;
  return [...links.filter((l) => routesHere(l.workspaceId)), ...links.filter((l) => !routesHere(l.workspaceId))].map(
    ({ teamId, slackUserId }) => ({ teamId, slackUserId })
  );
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
  const body = `${escapeSlackText(text)}\n<${sessionLaunchUrl(target.workbenchId)}|Open session in Talyn>`;
  if (body.length > SLACK_DM_MAX_CHARS) {
    throw new SlackSessionReplyError(
      'invalid_text',
      400,
      `The DM must be ${SLACK_DM_MAX_CHARS.toLocaleString('en-US')} characters or fewer, with the session link Talyn adds. This one is ${body.length.toLocaleString('en-US')}.`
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
  // The best link whose team Talyn can still post in. When none works, report the best link's problem.
  const installs = await installsOf([...new Set(candidates.map((c) => c.teamId))]);
  const link = candidates.find((c) => refusalFor(installs.get(c.teamId)) === null);
  if (!link) throw refusalFor(installs.get(candidates[0].teamId))!;

  try {
    // A user id as the channel posts in the bot's DM with that person (the app's Messages tab).
    const response = await callSlackAsBot<{ ts?: string; channel?: string }>(link.teamId, 'chat.postMessage', {
      channel: link.slackUserId,
      text: body,
    });
    if (!response.ts) throw new SlackSessionReplyError('slack_error', 502, 'Slack did not return a message timestamp.');
    return { teamId: link.teamId, channelId: response.channel ?? link.slackUserId, ts: response.ts };
  } catch (err) {
    if (isSlackRateLimited(err)) {
      const retryAfterSeconds = Math.ceil((err.retryAfterMs ?? 60_000) / 1000);
      throw new SlackSessionReplyError('slack_rate_limited', 429, `Slack is rate limiting Talyn. Retry in ${retryAfterSeconds} seconds.`, retryAfterSeconds);
    }
    if (err instanceof SlackApiError && err.code === 'missing_scope') {
      throw new SlackSessionReplyError('slack_scope_missing', 409, `The Slack app is missing ${err.needed ?? 'chat:write'}. Install the Slack app again to grant it.`);
    }
    if (isDeadSlackTokenError(err) || (err instanceof SlackApiError && err.code === 'no_bot_token')) {
      throw new SlackSessionReplyError('slack_not_installed', 409, 'Talyn has no usable Slack token for your team. Install the Slack app again.');
    }
    if (err instanceof SlackApiError && err.code === 'messages_tab_disabled') {
      throw new SlackSessionReplyError('slack_dm_disabled', 409, 'The Talyn Slack app cannot send DMs: its App Home Messages tab is off.');
    }
    if (err instanceof SlackApiError) {
      throw new SlackSessionReplyError('slack_error', 502, `Slack refused the DM: ${err.code}.`);
    }
    throw err;
  }
}
