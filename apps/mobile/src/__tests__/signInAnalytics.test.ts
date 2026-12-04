import { loggedInProperties, signInFailedProperties } from '../auth/signInAnalytics';

describe('sign-in analytics', () => {
  it.each([
    ['no failure details', { issue: 'cancelled', detail: 'dismiss' }, { stage: 'cancelled', detail: 'dismiss' }],
    ['a timeout', { issue: 'timeout', failure: { seq: 1, elapsedMs: 300_000 } }, { stage: 'callback_timeout', elapsedMs: 300_000 }],
    ['a quick iOS cancel', { issue: 'cancelled', detail: 'cancel: error 1', failure: { seq: 2, elapsedMs: 1800 } },
      { stage: 'cancelled', detail: 'cancel: error 1', elapsedMs: 1800 }],
    ['an unexpected return', { issue: 'invalid', failure: { seq: 3, elapsedMs: 0, finalUrlScheme: 'https', finalUrlHost: 'app.talyn.dev' } },
      { stage: 'invalid', elapsedMs: 0, finalUrlScheme: 'https', finalUrlHost: 'app.talyn.dev' }],
    ['a late callback link', { issue: 'expired', failure: { seq: 4, elapsedMs: 9000, finalUrlScheme: 'talyn-mobile', finalUrlHost: 'auth', lateCallback: true as const } },
      { stage: 'expired', elapsedMs: 9000, finalUrlScheme: 'talyn-mobile', finalUrlHost: 'auth', lateCallback: true }],
    ['a failure with no issue', { issue: null, failure: { seq: 5 } }, { stage: 'failed' }],
  ] as const)('reports %s', (_name, snapshot, expected) => {
    expect(signInFailedProperties(snapshot)).toEqual(expected);
  });
  it('never reports the failure sequence number', () => {
    expect(signInFailedProperties({ issue: 'failed', failure: { seq: 9, elapsedMs: 1 } })).not.toHaveProperty('seq');
  });
  it.each([
    [{}, undefined],
    [{ lateCallback: true as const }, { lateCallback: true }],
  ])('reports logged_in for %j', (snapshot, expected) => {
    expect(loggedInProperties(snapshot)).toEqual(expected);
  });
});
