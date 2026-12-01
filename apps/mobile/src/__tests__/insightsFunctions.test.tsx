import { render, screen } from '@testing-library/react-native';
import type { InsightsFunctionUsage } from '@talyn/shared';

import { AgentFunctions } from '../features/insights/AgentFunctions';

const row = (kind: InsightsFunctionUsage['kind'], values: Partial<InsightsFunctionUsage> = {}): InsightsFunctionUsage => ({
  kind, runs: 2, tokenRuns: 0, costRuns: 0, costMicros: null,
  inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, ...values,
});

it('shows functions, missing tokens, and cost estimates', async () => {
  await render(<AgentFunctions rows={[
    row('workbench', { tokenRuns: 2, inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40 }),
    row('workbench_schedule'), row('workbench_automation'), row('workbench_parent'),
    row('review_unit', { costRuns: 2, costMicros: 5_400_000_000 }), row('task'),
  ]} />);
  for (const label of ['Sessions', 'Sessions from schedules', 'Sessions from automations', 'Sessions from parent sessions', 'Code review', 'Tasks']) {
    expect(screen.getByText(label)).toBeTruthy();
  }
  expect(screen.getByText('190 tokens')).toBeTruthy();
  expect(screen.getByText('Estimated cost: $5,400.00')).toBeTruthy();
  expect(screen.getByText('2 runs · Tokens reported: 0 · Cost reported: 2')).toBeTruthy();
  expect(screen.getAllByText('Not reported').length).toBeGreaterThan(0);
  expect(screen.getByText(/Codex reports no cost/)).toBeTruthy();
});

it('hides the breakdown when an older server sends no function rows', async () => {
  await render(<AgentFunctions rows={[]} />);
  expect(screen.queryByText('Agent usage: By function')).toBeNull();
});
