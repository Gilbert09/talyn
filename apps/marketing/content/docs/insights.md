---
title: Insights
description: See where your box-hours and agent tokens go, what your agents shipped, and how fast sessions start, for each workspace.
---

The **Insights** page shows how a workspace uses Talyn: box time, agent tokens, what got done, and how fast things start. Select **Insights** in the sidebar to open it.

Insights covers one workspace, and only its owner can see it. Days are in UTC.

## Pick a range

Choose **Today**, **Yesterday**, **Last 7 days**, **Last 30 days**, **This billing period** or **Custom**. Today and Yesterday are UTC days. A custom range can be up to 366 days.

## What it shows

**Compute**: box time, the number of box runs started, box-hours per day, and box time split by kind of work and by box size. The footer shows how much of your plan's box-hours this billing period has used.

**Agent usage**: token counts, session turns, Claude steps, and daily tokens. The totals include reported review usage. Breakdowns show tokens by token kind, function, agent, and model.

**By function** shows these groups on web, desktop, and mobile:

- **Sessions**: sessions without a retained origin link. This includes sessions that a person starts and manual schedule runs.
- **Sessions from schedules**: sessions linked to a scheduled run.
- **Sessions from automations**: sessions linked to an automation run.
- **Sessions from parent sessions**: sessions with a parent link.
- **Code review**: review units, including lenses, sweeps, and judges.
- **Tasks**: terminal task records. Their token counts and costs are unknown.

Each session turn counts as one run. Each review unit or terminal task record also counts as one run. Session groups use schedule links first, then automation links, then parent links. A session appears in one group only. Removed origin links can move usage into **Sessions**.

Session tokens come from stored turn usage. New review tokens come from the fleet's final result. Input, output, cache read, and cache creation counts stay separate. Codex input excludes cached tokens, so each token counts once. Old reviews retain their costs, but their token counts are unknown.

Each row shows how many runs reported tokens and costs. **Not reported** means unknown, not zero. Totals include reported values only. Tasks can reuse one record across several runs. A separate ledger is needed before Talyn can show reliable task usage.

Session usage uses the turn end time. Review usage uses the unit settlement time. Tasks use their completion time, or their last update when no completion time exists. The range includes its start and excludes its end.

**Estimated cost at API prices** is the agent's own estimate. It is not a Talyn bill. Codex reports no cost. Your workspace's Claude or Codex subscription pays for its tokens.

A code review fix can use an existing session or a task. No stored session-creation link identifies a separate fix origin. Those fixes stay with their session group or **Tasks**.

**Output**: sessions created, sessions with a pull request, pull requests merged, tasks created and completed, and fix runs.

**Speed**: how long it takes for a box to start, a sleeping box to wake, the agent's first reply, and a turn to start. Each shows the median (p50) and the slowest tenth (p90).

**Top lists**: the ten repositories and the ten sessions that used the most box-hours, and the most session tokens.

