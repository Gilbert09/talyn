import { validateCodeReviewStart } from '@talyn/shared';
import { describe, expect, it } from 'vitest';
import { ANTIGRAVITY_STATE_PATHS, antigravityAuthenticationRequired, antigravityCliModel, buildAntigravityArgv, createAgentStreamParser,
  createAntigravityStreamParser, fleetAgentForModel, fleetProviderForModel, isStoredFleetModelId, resolveFleetModel, FEATURE_FLAGS, ACCOUNT_FEATURE_FLAGS,
  type WorkbenchEffort } from '@talyn/shared';

const init = { event: 'init', conversation_id: 'conversation', init: { model: 'gemini-4-hydrogen-low', cwd: '/tmp', tools: ['run_command'], permission_mode: 'always-proceed' } };
const step = (payload: object) => JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conversation', ...payload } });

describe('Antigravity runtime', () => {
  it('builds unattended and resumed argv without a shell', () => {
    expect(buildAntigravityArgv({ prompt: 'hello; $(secret)', model: 'gemini-4-hydrogen', effort: 'low', resumeSessionId: 'conversation' })).toEqual([
      'agy', '-p', 'hello; $(secret)', '--output-format', 'stream-json', '--dangerously-skip-permissions', '--model', 'gemini-4-hydrogen-low', '--conversation', 'conversation',
    ]);
  });
  it('sends no --effort and no --model without a model', () => {
    expect(buildAntigravityArgv({ prompt: 'p', effort: 'high', planMode: true })).toEqual([
      'agy', '-p', 'p', '--output-format', 'stream-json', '--dangerously-skip-permissions', '--mode', 'plan',
    ]);
  });
  it.each<[string, WorkbenchEffort | undefined, string]>([
    ['gemini-4-hydrogen', 'low', 'gemini-4-hydrogen-low'],
    ['gemini-4-hydrogen', 'medium', 'gemini-4-hydrogen-medium'],
    ['gemini-4-hydrogen', 'high', 'gemini-4-hydrogen-high'],
    ['gemini-4-hydrogen', 'xhigh', 'gemini-4-hydrogen-xhigh'],
    ['gemini-4-hydrogen', 'max', 'gemini-4-hydrogen-xhigh'],
    ['gemini-4-hydrogen', undefined, 'gemini-4-hydrogen-high'],
    ['gemini-4-neon', 'low', 'gemini-4-neon-xhigh'],
    ['gemini-4-neon', 'max', 'gemini-4-neon-xhigh'],
    ['gemini-4-carbon', 'medium', 'gemini-4-carbon-xhigh'],
    ['gemini-4-carbon', undefined, 'gemini-4-carbon-xhigh'],
    ['gemini-4-hydrogen-medium', 'xhigh', 'gemini-4-hydrogen-medium'],
    ['gemini-5-future', 'max', 'gemini-5-future-xhigh'],
    ['gemini-5-future', 'low', 'gemini-5-future-low'],
  ])('runs %s at %s as %s', (model, effort, expected) => {
    expect(antigravityCliModel(model, effort)).toBe(expected);
  });
  it.each([
    ['gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen'], ['gemini-4-hydrogen-high', 'gemini-4-hydrogen'],
    ['gemini-4-hydrogen-medium', 'gemini-4-hydrogen'], ['gemini-4-hydrogen-low', 'gemini-4-hydrogen'],
    ['gemini-4-neon-xhigh', 'gemini-4-neon'], ['gemini-4-carbon-xhigh', 'gemini-4-carbon'],
  ])('moves the old id %s to %s', (old, model) => {
    expect(isStoredFleetModelId(old)).toBe(true);
    expect(resolveFleetModel(old)).toBe(model);
  });
  it.each(['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen-low', 'gemini-4-neon-xhigh'])(
    'routes %s to Google', (model) => { expect(fleetProviderForModel(model)).toBe('google'); expect(fleetAgentForModel(model)).toBe('antigravity'); },
  );
  it('normalizes init, streamed text, usage, and the result across adoption', () => {
    const parser = createAntigravityStreamParser();
    expect(parser.push(JSON.stringify(init))[0]).toMatchObject({ type: 'system', subtype: 'init', session_id: 'conversation' });
    parser.push(step({ step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'o' }));
    const adopted = createAgentStreamParser('antigravity', parser.snapshot());
    const events = adopted.push(step({ step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'k', usage: { input_tokens: 10574, cache_read_tokens: 8525 } }));
    expect(events.at(-1)).toMatchObject({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } });
    const result = adopted.push(JSON.stringify({ event: 'result', result: { conversation_id: 'conversation', status: 'SUCCESS', response: 'ok\n', duration_seconds: 2.27, num_turns: 1,
      usage: { input_tokens: 10574, output_tokens: 2, thinking_tokens: 0, cache_read_tokens: 8525, total_tokens: 10576 } } }))[0];
    expect(result).toMatchObject({ type: 'result', is_error: false, usage: { input_tokens: 2049, output_tokens: 2, cache_read_input_tokens: 8525 } });
    expect(result.total_cost_usd).toBeUndefined();
    expect(adopted.contextUsage?.usedTokens).toBe(10574);
    expect(adopted.result).toMatchObject({ durationMs: 2270, text: 'ok\n', isError: false });
  });
  it('pairs tools and subagents once', () => {
    const parser = createAntigravityStreamParser();
    parser.push(JSON.stringify(init));
    const tool = step({ step_index: 4, state: 'DONE', step_type: 'tool', tool_info: { name: 'run_command', parameters: { CommandLine: 'echo hello' }, output: 'hello\r\n' } });
    expect(parser.push(tool).map((e) => e.type)).toEqual(['assistant', 'user']);
    expect(parser.push(tool)).toEqual([]);
    const events = parser.push(step({ step_index: 5, state: 'DONE', step_type: 'tool', subagent_info: { subagents: [{ type_name: 'research', role: 'Read the code', conversation_id: 'child' }] } }));
    expect(events[0]).toMatchObject({ message: { content: [{ type: 'tool_use', name: 'Agent', input: { subagent_type: 'research', description: 'Read the code' } }] } });
  });
  it('keeps result errors visible', () => {
    const parser = createAntigravityStreamParser();
    const events = parser.push(JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'authentication failed or timed out' } }));
    expect(events[0]).toMatchObject({ type: 'result', is_error: true });
    expect(parser.result?.isError).toBe(true);
  });
  it.each([['Authentication required. Please visit the URL to log in:', true], ['authentication failed or timed out', true], ['network timed out', false]])('detects authentication rejection: %s', (text, expected) => {
    expect(antigravityAuthenticationRequired(text)).toBe(expected);
  });
  it('gates clients and permits exactly two login paths', () => {
    expect(FEATURE_FLAGS.antigravity).toMatchObject({ fallback: false, availability: 'gated', envOverride: 'ANTIGRAVITY_ENABLED' });
    expect(ACCOUNT_FEATURE_FLAGS).toContain('antigravity');
    expect(ANTIGRAVITY_STATE_PATHS).toHaveLength(2);
  });
});

it.each([{ model: 'gemini-4-hydrogen-low' }, { agent: 'antigravity' }])('refuses Antigravity reviews: %j', (input) => {
  expect(() => validateCodeReviewStart(input)).toThrow('sessions only');
});
