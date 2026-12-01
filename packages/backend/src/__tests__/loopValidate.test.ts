import { describe, it, expect } from 'vitest';
import { emptyLoopInput, loopInputProblem, validateLoop, type LoopInput } from '@talyn/shared';

/**
 * `validateLoop` — the one definition of what a saveable loop is.
 *
 * The messages are part of the contract, not incidental: the route passes them
 * through verbatim as a 400 and the editor shows them under the Save button, so
 * a person reads every one of these strings.
 */

const VALID: LoopInput = {
  name: 'Morning triage',
  prompt: 'Look at yesterday’s failing checks and fix what you can.',
  cron: '0 9 * * 1-5',
  timezone: 'Europe/London',
  provider: 'selfhosted',
  model: 'claude-sonnet-5-5',
  repositoryId: 'repo-1',
  repoFullName: 'Gilbert09/talyn',
};

const withField = (patch: Partial<LoopInput>): LoopInput => ({ ...VALID, ...patch });

describe('validateLoop', () => {
  it('refuses Antigravity schedules', () => {
    expect(() => validateLoop(withField({ model: 'gemini-4-hydrogen-low' }))).toThrow('sessions only');
  });
  it('accepts a complete loop and fills the defaults', () => {
    const out = validateLoop(VALID);
    expect(out.enabled).toBe(true);
    // Skip is the default, and it is what makes a tight schedule harmless.
    expect(out.concurrency).toBe('skip');
    expect(out.name).toBe('Morning triage');
    // Every schedule starts a session.
    expect(out.target).toBe('session');
  });

  it.each([null, undefined, 'a string', 42, []])('refuses %j as a loop', (raw) => {
    expect(() => validateLoop(raw)).toThrow(/must be an object/);
  });

  describe('name', () => {
    it.each([{ name: '' }, { name: '   ' }, { name: 42 as unknown as string }])(
      'refuses %j',
      (patch) => {
        expect(() => validateLoop(withField(patch))).toThrow(/name must be a non-empty string/);
      }
    );

    it('refuses one over the length limit', () => {
      expect(() => validateLoop(withField({ name: 'x'.repeat(81) }))).toThrow(/80 characters/);
    });

    it('trims rather than refusing', () => {
      expect(validateLoop(withField({ name: '  Morning  ' })).name).toBe('Morning');
    });
  });

  describe('prompt', () => {
    it.each(['', '   '])('refuses %j and says why a loop needs one', (prompt) => {
      expect(() => validateLoop(withField({ prompt }))).toThrow(/needs a prompt/);
    });
  });

  describe('schedule', () => {
    it('refuses a six-field expression', () => {
      expect(() => validateLoop(withField({ cron: '0 0 9 * * *' }))).toThrow(/five fields/);
    });

    it('refuses an expression that never fires', () => {
      expect(() => validateLoop(withField({ cron: '0 0 30 2 *' }))).toThrow(/no future runs/);
    });

    it('refuses an unknown timezone by name', () => {
      expect(() => validateLoop(withField({ timezone: 'Mars/Olympus' }))).toThrow(
        /"Mars\/Olympus" is not a timezone/
      );
    });

    it('refuses a missing timezone with an example', () => {
      // There is no sensible default here. Guessing UTC would silently move
      // somebody's 09:00 loop by up to half a day.
      expect(() => validateLoop(withField({ timezone: '' }))).toThrow(/Europe\/London/);
    });
  });

  describe('provider and model coherence', () => {
    it('refuses a Claude model on PostHog Code, because a schedule starts a session', () => {
      expect(() => validateLoop(withField({ provider: 'posthog_code', model: 'claude-sonnet-5' }))).toThrow(
        /sessions run on Talyn Fleet/
      );
    });

    it('accepts either vendor on the fleet', () => {
      expect(validateLoop(withField({ provider: 'selfhosted', model: 'gpt-6.1-terra' })).model).toBe(
        'gpt-6.1-terra'
      );
      expect(validateLoop(withField({ provider: 'selfhosted', model: 'claude-fable-5-1' })).model).toBe(
        'claude-fable-5-1'
      );
    });

    it('refuses a fleet-only model on PostHog Code, naming the right catalogue', () => {
      // The directed message is the point. "Invalid model" costs the reader ten
      // minutes; naming which catalogue it belongs to costs them none.
      expect(() =>
        validateLoop(withField({ provider: 'posthog_code', model: 'gpt-6.1-sol' }))
      ).toThrow(/Talyn Fleet model — PostHog Code runs Claude models only/);
    });

    it('refuses a model neither catalogue has', () => {
      expect(() => validateLoop(withField({ provider: 'posthog_code', model: 'gpt-4' }))).toThrow(
        /not a model PostHog Code can run/
      );
      expect(() =>
        validateLoop(withField({ provider: 'selfhosted', model: 'gpt-4' }))
      ).toThrow(/not a model Talyn Fleet can run/);
    });

    it('accepts a RETIRED fleet model so an old loop still opens and saves', () => {
      // Stored fleet ids are perishable — OpenAI withdraws them from the
      // ChatGPT sign-in path on its own schedule. Refusing one here would mean
      // a loop whose editor cannot be saved at all; dispatch remaps it instead.
      expect(
        validateLoop(withField({ provider: 'selfhosted', model: 'gpt-5.1-codex' })).model
      ).toBe('gpt-5.1-codex');
    });

    it('refuses an unknown provider', () => {
      expect(() =>
        validateLoop(withField({ provider: 'codex_cloud' as LoopInput['provider'] }))
      ).toThrow(/posthog_code or selfhosted/);
    });
  });

  describe('target', () => {
    it('accepts a session on Talyn Fleet', () => {
      expect(
        validateLoop(
          withField({ target: 'session', provider: 'selfhosted', model: 'gpt-6.1-sol' })
        ).target
      ).toBe('session');
    });

    it('starts a session when no target is given', () => {
      expect(validateLoop(withField({ target: undefined })).target).toBe('session');
    });

    it('refuses a cloud task, and says a schedule starts a session', () => {
      expect(() => validateLoop(withField({ target: 'task' }))).toThrow(
        /a schedule starts a session\. Schedules cannot start cloud tasks/
      );
    });

    it.each([undefined, 'session'] as const)('refuses PostHog Code with target %j', (target) => {
      expect(() =>
        validateLoop(withField({ target, provider: 'posthog_code', model: 'claude-opus-5' }))
      ).toThrow(/sessions run on Talyn Fleet/);
    });

    it.each(['thread', '', 42])('refuses the unknown target %j', (target) => {
      expect(() => validateLoop(withField({ target: target as LoopInput['target'] }))).toThrow(
        /target must be session/
      );
    });
  });

  describe('repository', () => {
    it('refuses a loop with no repository, and says why one is needed', () => {
      expect(() => validateLoop(withField({ repositoryId: '' }))).toThrow(/repository to clone/);
    });

    it.each(['', 'talyn', 'a/b/c', 'has space/repo'])('refuses repoFullName %j', (repoFullName) => {
      expect(() => validateLoop(withField({ repoFullName }))).toThrow(/owner\/repo/);
    });
  });

  describe('concurrency', () => {
    it.each(['skip', 'allow'] as const)('accepts %s', (concurrency) => {
      expect(validateLoop(withField({ concurrency })).concurrency).toBe(concurrency);
    });

    it('refuses anything else', () => {
      expect(() =>
        validateLoop(withField({ concurrency: 'queue' as LoopInput['concurrency'] }))
      ).toThrow(/skip or allow/);
    });
  });
});

describe('internet access', () => {
  it('is off unless asked for', () => {
    // The default has to be the closed one: a loop that quietly had a route off
    // the box would be the opposite of what somebody who never saw the switch
    // expects.
    expect(validateLoop(VALID).internetAccess).toBe(false);
  });

  it('is on when asked for', () => {
    expect(validateLoop(withField({ internetAccess: true })).internetAccess).toBe(true);
  });

  it('reads only a real boolean', () => {
    expect(() =>
      validateLoop(withField({ internetAccess: 'yes' as unknown as boolean }))
    ).toThrow(/must be a boolean/);
  });

  it('does not read a truthy string as a yes', () => {
    // The value survives a round trip through jsonb and a stored shape from an
    // older client. Truthiness on the one switch that opens a network is how a
    // loop ends up routed because somebody wrote "false".
    expect(() => validateLoop(withField({ internetAccess: 'false' as unknown as boolean }))).toThrow();
  });
});

describe('space', () => {
  it.each([
    ['absent', undefined],
    ['null', null],
    ['an empty string', ''],
    ['only spaces', '   '],
  ])('is Personal (null) when %s', (_label, spaceId) => {
    expect(validateLoop({ ...VALID, spaceId }).spaceId).toBeNull();
  });

  it('keeps a space id, trimmed', () => {
    expect(validateLoop(withField({ spaceId: ' space-1 ' })).spaceId).toBe('space-1');
  });

  it.each([42, true, ['space-1'], { id: 'space-1' }])('refuses %j', (spaceId) => {
    expect(() => validateLoop({ ...VALID, spaceId })).toThrow(/spaceId must be a space id, or null for Personal/);
  });

  it('opens a blank editor and an old loop on Personal', () => {
    expect(emptyLoopInput('UTC').spaceId).toBeNull();
  });
});

describe('loopInputProblem', () => {
  it('reports the blank editor as incomplete rather than throwing', () => {
    // It drives the Save button's disabled state, so it must answer for every
    // half-finished form the editor can be in.
    expect(loopInputProblem(emptyLoopInput('UTC'))).toMatch(/name/);
  });

  it('is null for a loop the validator accepts', () => {
    expect(loopInputProblem(VALID)).toBeNull();
  });

  it('returns exactly the message the server would 400 with', () => {
    // One definition of "valid", so the disabled button and the server cannot
    // disagree about what is wrong.
    const bad = withField({ model: 'gpt-4' });
    let thrown = '';
    try {
      validateLoop(bad);
    } catch (err) {
      thrown = (err as Error).message;
    }
    expect(loopInputProblem(bad)).toBe(thrown);
    expect(thrown).toMatch(/not a model Talyn Fleet can run/);
  });
});
