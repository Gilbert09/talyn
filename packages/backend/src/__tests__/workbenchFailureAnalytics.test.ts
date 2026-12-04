import { describe, expect, it } from 'vitest';
import { workbenchFailedProperties, type WorkbenchFailure } from '../services/workbenches/failureAnalytics.js';
import { requestedModel } from '../services/workbenches/credentialPolicy.js';
import { normaliseMessage } from '../services/workbenches/turns.js';

const failure: WorkbenchFailure = {
  workspaceId: 'ws',
  workbenchId: 'wb',
  reason: 'provision_failed',
  agent: 'codex',
  requestedModel: 'gpt-6.1-sol',
  runtime: 'sandbox',
  kind: 'session',
  message: 'The sandbox did not start: no room',
};

describe('workbenchFailedProperties', () => {
  it('describes a session that failed to start', () => {
    expect(workbenchFailedProperties(failure)).toEqual({
      scope: 'session',
      reason: 'provision_failed',
      workbench_id: 'wb',
      agent: 'codex',
      model: 'gpt-6.1-sol',
      runtime: 'sandbox',
      kind: 'session',
      error_reason: 'The sandbox did not start: no room',
    });
  });

  it('describes a failed chat turn, and names a retired id beside the model that ran', () => {
    expect(workbenchFailedProperties({ ...failure, chatId: 'chat', turn: 1, reason: 'launch_failed', requestedModel: 'gpt-5.6-sol' }))
      .toMatchObject({ scope: 'chat', chat_id: 'chat', turn: 1, reason: 'launch_failed', model: 'gpt-6.1-sol', model_requested: 'gpt-5.6-sol' });
  });

  it('sends a null model for the agent default, and caps the message', () => {
    const props = workbenchFailedProperties({ ...failure, requestedModel: null, message: 'x'.repeat(1000) });
    expect(props.model).toBeNull();
    expect(props).not.toHaveProperty('model_requested');
    expect(props.error_reason).toHaveLength(300);
  });
});

describe('requestedModel', () => {
  it.each([
    ['gpt-5.6-sol', 'gpt-6.1-sol'],
    [' gpt-6.1-terra ', 'gpt-6.1-terra'],
    ['gpt-custom', 'gpt-custom'],
    ['', null],
    [null, null],
    [42, null],
  ])('reads %j as %j', (input, expected) => {
    expect(requestedModel(input)).toBe(expected);
  });

  it('replaces a retired id on a sent message', () => {
    expect(normaliseMessage({ text: 'go', model: 'gpt-5.6-sol' }).model).toBe('gpt-6.1-sol');
  });
});
