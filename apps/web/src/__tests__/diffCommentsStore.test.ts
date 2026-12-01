import { beforeEach, describe, expect, it } from 'vitest';
import type { DiffComment } from '@talyn/shared';
import { useDiffCommentsStore } from '../stores/diffComments';

const KEY = 'talyn.diffComments.v1';
const c = (id: string): DiffComment => ({ id, path: 'a.ts', side: 'additions', startLine: 1, endLine: 1, text: id });
const stored = () => JSON.parse(window.localStorage.getItem(KEY) ?? '{}') as Record<string, DiffComment[]>;
const store = () => useDiffCommentsStore.getState();

beforeEach(() => {
  window.localStorage.clear();
  useDiffCommentsStore.setState({ byWorkbench: {} });
});

describe('diff comment drafts store', () => {
  it('saves per session, and an empty list removes the session', () => {
    store().add('s1', c('a'));
    store().add('s2', c('b'));
    expect(Object.keys(stored())).toEqual(['s1', 's2']);
    store().remove('s1', 'a');
    expect(Object.keys(stored())).toEqual(['s2']);
    expect(store().byWorkbench.s1).toBeUndefined();
  });

  it('keeps what another tab saved for other sessions when this tab writes', () => {
    store().add('s1', c('a'));
    // Another tab adds a draft for s2 and removes s1's.
    window.localStorage.setItem(KEY, JSON.stringify({ s2: [c('other')] }));
    store().add('s3', c('mine'));
    expect(stored()).toEqual({ s2: [c('other')], s3: [c('mine')] });
    expect(store().byWorkbench).toEqual({ s2: [c('other')], s3: [c('mine')] });
  });

  it.each([
    ['a change by another tab', KEY, JSON.stringify({ s9: [c('z')] }), { s9: [c('z')] }],
    ['a removal by another tab', KEY, null, {}],
    ['a clear of all storage', null, null, {}],
  ])('takes %s from the storage event', (_name, key, newValue, expected) => {
    store().add('s1', c('a'));
    window.dispatchEvent(new StorageEvent('storage', { key, newValue }));
    expect(store().byWorkbench).toEqual(expected);
  });

  it('ignores storage events for other keys', () => {
    store().add('s1', c('a'));
    window.dispatchEvent(new StorageEvent('storage', { key: 'other', newValue: '{}' }));
    expect(store().byWorkbench.s1).toHaveLength(1);
  });

  it('clearAll forgets every draft in memory and in storage', () => {
    store().add('s1', c('a'));
    store().clearAll();
    expect(store().byWorkbench).toEqual({});
    expect(window.localStorage.getItem(KEY)).toBeNull();
  });

  it('keeps the newest 50 sessions', () => {
    for (let i = 0; i < 55; i++) store().add(`s${i}`, c(`c${i}`));
    const keys = Object.keys(stored());
    expect(keys).toHaveLength(50);
    expect(keys[0]).toBe('s5');
    expect(keys.at(-1)).toBe('s54');
  });
});
