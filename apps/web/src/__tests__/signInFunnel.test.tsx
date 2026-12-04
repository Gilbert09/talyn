import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';

vi.mock('../lib/analytics', () => ({ trackEvent: vi.fn() }));

const { trackEvent } = await import('../lib/analytics');
const { noteSignInModalClosed, useMarkSignInWaiting, useSignInAbandon, useSignInWaiting } = await import('../lib/signInFunnel');

const abandoned = () => vi.mocked(trackEvent).mock.calls.filter(([name]) => name === 'cloud_provider_signin_abandoned').map(([, props]) => props);

let visibility: DocumentVisibilityState = 'visible';
function setVisibility(next: DocumentVisibilityState) {
  visibility = next;
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-01T10:00:00Z'));
  visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('useSignInAbandon', () => {
  it.each(['cancel', 'back', 'timeout'] as const)('reports via %s once and not again on unmount', (via) => {
    const { result, unmount } = renderHook(() => useSignInAbandon());
    act(() => result.current.begin('claude', 'claude_oauth'));
    act(() => result.current.abandon(via));
    unmount();
    expect(abandoned()).toEqual([{
      provider: 'selfhosted', agent: 'claude', method: 'claude_oauth', via,
      elapsed_ms: 0, was_hidden: false, hidden_ms: 0, tab_opened: null, resumed: false,
    }]);
  });

  it('reports unmounted when the component goes away on its own', () => {
    const { result, unmount } = renderHook(() => useSignInAbandon());
    act(() => result.current.begin('claude', 'claude_oauth'));
    unmount();
    expect(abandoned()[0]).toMatchObject({ via: 'unmounted' });
  });

  it('reports modal_closed when the dialog closed it', () => {
    const { result, unmount } = renderHook(() => useSignInAbandon());
    act(() => result.current.begin('claude', 'claude_oauth'));
    noteSignInModalClosed();
    unmount();
    expect(abandoned()[0]).toMatchObject({ via: 'modal_closed' });
  });

  it('reports unmounted when the dialog closed long before', () => {
    noteSignInModalClosed();
    vi.setSystemTime(Date.now() + 5_000);
    const { result, unmount } = renderHook(() => useSignInAbandon());
    act(() => result.current.begin('claude', 'claude_oauth'));
    unmount();
    expect(abandoned()[0]).toMatchObject({ via: 'unmounted' });
  });

  it('counts time in the background and whether the tab opened', () => {
    const { result } = renderHook(() => useSignInAbandon());
    act(() => result.current.begin('claude', 'claude_oauth'));
    act(() => result.current.tabOpened(true));
    setVisibility('hidden');
    vi.setSystemTime(Date.now() + 40_000);
    setVisibility('visible');
    vi.setSystemTime(Date.now() + 5_000);
    setVisibility('hidden');
    vi.setSystemTime(Date.now() + 10_000);
    act(() => result.current.abandon('cancel'));
    expect(abandoned()[0]).toMatchObject({ was_hidden: true, hidden_ms: 50_000, elapsed_ms: 55_000, tab_opened: true });
  });

  it('ignores background time before or after a sign-in', () => {
    const { result } = renderHook(() => useSignInAbandon());
    setVisibility('hidden');
    setVisibility('visible');
    act(() => result.current.begin('claude', 'claude_oauth', { resumed: true }));
    act(() => result.current.tabOpened(false));
    act(() => result.current.abandon('back'));
    expect(abandoned()[0]).toMatchObject({ was_hidden: false, hidden_ms: 0, tab_opened: false, resumed: true });
  });

  it('reports nothing after end, or for a method that cannot be abandoned', () => {
    const { result, unmount } = renderHook(() => useSignInAbandon());
    act(() => result.current.begin('claude', 'claude_oauth'));
    expect(result.current.active()).toBe(true);
    act(() => result.current.end());
    expect(result.current.active()).toBe(false);
    act(() => result.current.begin('claude', 'claude_api_key'));
    unmount();
    expect(abandoned()).toHaveLength(0);
  });
});

describe('useSignInWaiting', () => {
  it('is true while any marker is on and mounted', () => {
    const waiting = renderHook(() => useSignInWaiting());
    expect(waiting.result.current).toBe(false);
    const first = renderHook(({ on }) => useMarkSignInWaiting('a', on), { initialProps: { on: true } });
    const second = renderHook(() => useMarkSignInWaiting('b', true));
    expect(waiting.result.current).toBe(true);
    first.rerender({ on: false });
    expect(waiting.result.current).toBe(true);
    second.unmount();
    expect(waiting.result.current).toBe(false);
  });
});
