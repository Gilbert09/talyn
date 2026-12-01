import { fleetAgentForModel, type AgentEvent, type InsightsTokenCounts } from '@talyn/shared';
import { codexTotals } from '../insights/turnUsageRows.js';

/** Read the last main result. Each result contains cumulative counts for the run. */
export function reviewResultTokens(events: readonly AgentEvent[], model: string | null): InsightsTokenCounts | null {
  const result = [...events].sort((a, b) => b.seq - a.seq).find((event) => event.type === 'result' && !event.parent_tool_use_id
    && event.usage && typeof event.usage === 'object' && !Array.isArray(event.usage));
  if (!result) return null;
  const usage = result.usage as Record<string, unknown>;
  const count = (value: unknown): number => {
    const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
    return Number.isFinite(n) && n >= 0 ? Math.min(2_147_483_647, Math.round(n)) : 0;
  };
  const normalized = {
    input_tokens: count(usage.input_tokens),
    output_tokens: count(usage.output_tokens),
    cache_read_input_tokens: count(usage.cache_read_input_tokens),
    cache_creation_input_tokens: count(usage.cache_creation_input_tokens),
  };
  if (fleetAgentForModel(model ?? '') === 'codex') {
    const { rawInput: _rawInput, ...tokens } = codexTotals(normalized);
    return tokens;
  }
  return {
    inputTokens: normalized.input_tokens,
    outputTokens: normalized.output_tokens,
    cacheReadTokens: normalized.cache_read_input_tokens,
    cacheWriteTokens: normalized.cache_creation_input_tokens,
  };
}
