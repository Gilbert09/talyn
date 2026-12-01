import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '@talyn/shared';
import { reviewResultTokens } from '../services/codeReview/usage.js';

const result = (seq: number, usage: unknown, extra: Partial<AgentEvent> = {}): AgentEvent => ({ seq, type: 'result', usage, ...extra });

describe('review result tokens', () => {
  it.each([undefined, null, [], 'unknown'])('keeps missing usage unknown: %s', (usage) => {
    expect(reviewResultTokens([result(1, usage)], 'claude-opus-4-6')).toBeNull();
  });
  it('uses the latest main result, without adding cumulative results or subagents', () => {
    expect(reviewResultTokens([
      result(2, { input_tokens: 20, output_tokens: 10, cache_read_input_tokens: 30, cache_creation_input_tokens: 40 }),
      result(1, { input_tokens: 15 }), result(3, { input_tokens: 999 }, { parent_tool_use_id: 'tool' }),
    ], 'claude-opus-4-6')).toEqual({ inputTokens: 20, outputTokens: 10, cacheReadTokens: 30, cacheWriteTokens: 40 });
  });
  it.each([[-1, 0], [NaN, 0], [Infinity, 0], ['12', 12], [1.6, 2]])('normalizes %s', (value, inputTokens) => {
    expect(reviewResultTokens([result(1, { input_tokens: value })], null)?.inputTokens).toBe(inputTokens);
  });
  it('counts cached Codex input once', () => {
    expect(reviewResultTokens([result(1, { input_tokens: 100, cache_read_input_tokens: 80, output_tokens: 10 })], 'gpt-5.1-codex'))
      .toEqual({ inputTokens: 20, outputTokens: 10, cacheReadTokens: 80, cacheWriteTokens: 0 });
  });
});
