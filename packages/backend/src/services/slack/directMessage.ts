import { slackScopeGrants } from '@talyn/shared';
import { desc, eq } from 'drizzle-orm';
import { getPoolDbClient } from '../../db/client.js';
import { slackInstallations, slackUserLinks } from '../../db/schema.js';
import { sessionLaunchUrl } from '../webApp.js';
import { isSlackRateLimited, SlackApiError } from './api.js';
import { SlackSessionReplyError } from './sessionReply.js';
import { callSlackAsBot } from './tokens.js';

export const SLACK_DM_MAX_CHARS = 40_000;

export interface SlackDmTarget {
  /** The Talyn user who gets the DM: always the caller, never someone else. */
  userId: string;
  /** The session that sends it. The DM links to it, and its workspace picks the Slack team. */
  workbenchId: string;
  workspaceId: string;
}

/**
 * The Slack identity to DM. A user can link more than one Slack team: the
 * link that routes to the session's workspace wins, else the newest link.
 */
async function linkFor(target: SlackDmTarget): Promise<{ teamId: string; slackUserId: string } | null> {
  const links = await getPoolDbClient()
    .select({ teamId: slackUserLinks.teamId, slackUserId: slackUserLinks.slackUserId, workspaceId: slackUserLinks.workspaceId })
    .from(slackUserLinks)
    .where(eq(slackUserLinks.userId, target.userId))
    .orderBy(desc(slackUserLinks.updatedAt), desc(slackUserLinks.id));
  const link = links.find((l) => l.workspaceId === target.workspaceId) ?? links[0];
  return link ? { teamId: link.teamId, slackUserId: link.slackUserId } : null;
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
  if (text.length > SLACK_DM_MAX_CHARS) {
    throw new SlackSessionReplyError('invalid_text', 400, 'text must be 40,000 characters or fewer.');
  }

  const link = await linkFor(target);
  if (!link) {
    throw new SlackSessionReplyError(
      'slack_not_linked',
      409,
      'Your Talyn account has no linked Slack account. Link Slack in Talyn settings first.'
    );
  }

  const [install] = await getPoolDbClient()
    .select({ scope: slackInstallations.scope })
    .from(slackInstallations)
    .where(eq(slackInstallations.teamId, link.teamId))
    .limit(1);
  if (!install) {
    throw new SlackSessionReplyError('slack_not_installed', 409, 'Talyn is no longer installed in your Slack team. Install the Slack app again.');
  }
  if (!slackScopeGrants(install.scope, 'chat:write')) {
    throw new SlackSessionReplyError('slack_scope_missing', 409, 'The Slack app is missing chat:write. Install the Slack app again to grant it.');
  }

  const body = `${text}\n<${sessionLaunchUrl(target.workbenchId)}|Open session in Talyn>`;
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
    if (err instanceof SlackApiError && err.code === 'no_bot_token') {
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
