import { INSIGHTS_FUNCTION_LABELS, formatTokenCount, formatUsd, totalTokens, type InsightsFunctionUsage } from '@talyn/shared';

import { AppText, Group, Row } from '../../components/UI';

export function AgentFunctions({ rows }: { rows: InsightsFunctionUsage[] }) {
  if (!rows.length) return null;
  return <Group title="Agent usage: By function"
    footer="Cost is the agent's own estimate at API prices. Codex reports no cost. Tokens and costs can be incomplete.">
    {rows.map((row, index) => <Row key={row.kind}
      title={row.label ?? INSIGHTS_FUNCTION_LABELS[row.kind]} divider={index < rows.length - 1}
      subtitle={`${row.runs} runs · Tokens reported: ${row.tokenRuns} · Cost reported: ${row.costRuns}`}
      trailing={<AppText variant="meta" tone="muted">{row.tokenRuns === 0 ? 'Not reported' : `${formatTokenCount(totalTokens(row))} tokens`}</AppText>}>
      <AppText variant="caption" tone="muted">Estimated cost: {row.costMicros === null ? 'Not reported' : formatUsd(row.costMicros)}</AppText>
    </Row>)}
    <Row title="Runs count session turns, review units, and task records." divider={false} />
  </Group>;
}
