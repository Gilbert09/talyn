---
title: Slack
navLabel: Slack sessions
description: Start a session with an emoji reaction, mention, or direct message in Slack.
---

Start a session from Slack. React to a message with your trigger emoji, mention `@Talyn`, or send Talyn a direct message. A session starts with the Slack thread as its brief.

Talyn shows session progress as reactions on the message that started it.
Channel automations can reply in threads. See the [Slack integration guide](/docs/integrations-slack).

## Set it up

1. In Talyn, open **Integrations > Slack > Connection**.
2. Select **Connect Slack** and install the Talyn app in your Slack workspace.
3. Select **Link my Slack account** to connect your Slack identity to your Talyn account.
4. Select **Add emoji** and pick one or more trigger emoji. Custom emoji from your Slack workspace work too.
5. If you have more than one Talyn workspace, pick the one that gets the sessions.
6. In each Slack channel where you want Talyn, run `/invite @Talyn`.

With no trigger emoji, reactions do not start a session. Mentions and direct messages still do.

## Start a session

In a channel where Talyn is a member, do one of these:

- React to a message with your trigger emoji.
- Mention `@Talyn` in a message or a thread.
- Send Talyn a direct message.

The session starts in the Talyn workspace of the person who started it, on that person's plan.

## How Talyn picks the repository

Talyn looks, in this order, for:

1. A GitHub link or `owner/repo` in the message.
2. A repository name in the message.
3. The repositories that earlier sessions from Slack used.
4. A code search on GitHub.
5. Your only repository, if you have one.

If no repository is a clear match, Talyn does not guess. It asks you to pick one in the app.

## Reactions

| Reaction | Means |
| --- | --- |
| 👀 | Starting |
| ⏳ | Working |
| ✅ | Done, or waiting for you |
| 🔗 | Pull request open |
| 🎉 | Merged |
| ❌ | Failed |
| ❓ | Needs a repository or an answer |

The session links back to the Slack thread.

## Reply in the thread

A session that started from Slack can post in its own Slack thread as the Talyn bot. It cannot post in any other thread.
The reply shows as Talyn, not as you. The agent uses the `talyn_slack_reply` tool for this.

The bot needs the `chat:write` permission. If the app was installed before Talyn asked for it, reinstall the Slack app from **Integrations > Slack > Connection**. A session started in a Slack thread then replies as Talyn.

## Get a DM from Talyn

Any session can send you a Slack DM as the Talyn bot. Ask for it in the prompt, for example in a daily loop: "Check my open pull requests and DM me a summary in Slack."
The agent uses the `talyn_slack_dm` tool. The DM starts with a line that names the session and says that an agent wrote the message. The agent's text follows as a quote, then a link to the session. A link with a label shows its host after the label, for example "PR 42 (github.com)", so a link cannot hide where it goes.

An agent can read text from other people, for example pull request comments. Be careful with a link in a DM that asks you to sign in or to enter a secret.

The DM goes only to the person who owns the session, never to someone else. Link your Slack account first in **Integrations > Slack > Connection**. If you linked more than one Slack workspace, Talyn uses the ones that route to the session's Talyn workspace. A DM never moves to a Slack workspace that routes to another Talyn workspace. If no linked Slack workspace routes to the session's Talyn workspace, Talyn uses your other links.

A session can send 10 DMs an hour. Slack shows no link previews in these DMs.

The bot needs the `chat:write` permission, and the Talyn app's **Messages** tab must be on in Slack.

## Slack text is untrusted

Anyone in a channel can write a message. Talyn keeps your instruction apart from the quoted Slack text, and tells the agent that the quoted text is untrusted.

## Disconnect

Open **Integrations > Slack > Connection** to **Unlink my account** or **Disconnect workspace**.
Only the person who installed the app can disconnect the workspace. Talyn then forgets its Slack token.
The app stays installed in Slack until you remove it there.
