import type { AuthSnapshot } from './controller';

type Properties = Record<string, string | number | boolean>;

/**
 * The `signin_failed` properties for a failed sign-in. `elapsedMs` and the final URL separate a person who closed
 * the browser at once from a flow that never came back to the app. Never a URL path, query, code, or token.
 */
export function signInFailedProperties(snapshot: Pick<AuthSnapshot, 'issue' | 'detail' | 'failure'>): Properties {
  const failure = snapshot.failure;
  return {
    stage: snapshot.issue === 'timeout' ? 'callback_timeout' : snapshot.issue ?? 'failed',
    ...(snapshot.detail ? { detail: snapshot.detail } : {}),
    ...(failure?.elapsedMs !== undefined ? { elapsedMs: failure.elapsedMs } : {}),
    ...(failure?.finalUrlScheme ? { finalUrlScheme: failure.finalUrlScheme } : {}),
    ...(failure?.finalUrlHost ? { finalUrlHost: failure.finalUrlHost } : {}),
    ...(failure?.lateCallback ? { lateCallback: true } : {}),
  };
}

/** The `logged_in` properties. A session from a late callback link means the auth browser did not return it. */
export function loggedInProperties(snapshot: Pick<AuthSnapshot, 'lateCallback'>): Properties | undefined {
  return snapshot.lateCallback ? { lateCallback: true } : undefined;
}
