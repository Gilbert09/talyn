import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { NotificationSilenceButton } from '../components/layout/NotificationSilenceButton';
import {
  areNotificationsSilenced,
  MAX_SILENCE_MINUTES,
  NOTIFICATIONS_SILENCED_UNTIL_KEY,
  readNotificationsSilencedUntil,
  resumeNotifications,
  silenceNotifications,
} from '../lib/notificationSilence';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resumeNotifications();
  localStorage.clear();
  vi.useRealTimers();
});

describe('notification silence', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-04T12:00:00Z'));
  });

  it.each([1, 15, 30, 60, 120, MAX_SILENCE_MINUTES])('persists a %s minute silence and expires on time', (minutes) => {
    const deadline = Date.now() + minutes * 60_000;
    silenceNotifications(minutes);
    expect(localStorage.getItem(NOTIFICATIONS_SILENCED_UNTIL_KEY)).toBe(String(deadline));
    expect(readNotificationsSilencedUntil()).toBe(deadline);
    vi.advanceTimersByTime(minutes * 60_000 - 1);
    expect(areNotificationsSilenced()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(areNotificationsSilenced()).toBe(false);
  });

  it.each([0, -1, 1.5, NaN, Infinity, MAX_SILENCE_MINUTES + 1])('rejects invalid duration %s', (minutes) => {
    silenceNotifications(minutes);
    expect(areNotificationsSilenced()).toBe(false);
  });

  it.each(['broken', 'Infinity', '-1', '0', 'null', '', '1e100', '999999999999999'])('ignores invalid stored deadline %s', (value) => {
    localStorage.setItem(NOTIFICATIONS_SILENCED_UNTIL_KEY, value);
    expect(readNotificationsSilencedUntil()).toBeNull();
  });

  it('reads an active deadline saved by an earlier app instance', () => {
    const until = Date.now() + 60_000;
    localStorage.setItem(NOTIFICATIONS_SILENCED_UNTIL_KEY, String(until));
    expect(readNotificationsSilencedUntil()).toBe(until);
  });

  it('keeps silence and resume working when storage is blocked', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('Blocked'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Blocked'); });
    silenceNotifications(15);
    expect(areNotificationsSilenced()).toBe(true);
    resumeNotifications();
    expect(areNotificationsSilenced()).toBe(false);
  });

  it('keeps the choice when storage reads work but writes fail', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Full'); });
    silenceNotifications(15);
    expect(areNotificationsSilenced()).toBe(true);
    resumeNotifications();
    expect(areNotificationsSilenced()).toBe(false);
  });

  it('updates the button when the timer expires', () => {
    silenceNotifications(1);
    render(<NotificationSilenceButton />);
    expect(screen.getByRole('button', { name: /Notifications silenced until/ })).toBeTruthy();
    act(() => vi.advanceTimersByTime(60_000));
    expect(screen.getByRole('button', { name: 'Silence notifications' })).toBeTruthy();
  });

  it('updates the button when another tab changes or clears storage', () => {
    render(<NotificationSilenceButton />);
    act(() => {
      localStorage.setItem(NOTIFICATIONS_SILENCED_UNTIL_KEY, String(Date.now() + 60_000));
      window.dispatchEvent(new StorageEvent('storage', { key: NOTIFICATIONS_SILENCED_UNTIL_KEY }));
    });
    expect(screen.getByRole('button', { name: /Notifications silenced until/ })).toBeTruthy();
    act(() => {
      localStorage.clear();
      window.dispatchEvent(new StorageEvent('storage', { key: null }));
    });
    expect(screen.getByRole('button', { name: 'Silence notifications' })).toBeTruthy();
  });
});

describe('notification silence button', () => {
  it.each([
    ['15 minutes', 15], ['30 minutes', 30], ['1 hour', 60], ['2 hours', 120],
  ])('silences notifications for %s', (label, minutes) => {
    render(<NotificationSilenceButton />);
    fireEvent.click(screen.getByRole('button', { name: 'Silence notifications' }));
    const before = Date.now();
    fireEvent.click(screen.getByRole('button', { name: String(label) }));
    expect(readNotificationsSilencedUntil()).toBeGreaterThanOrEqual(before + Number(minutes) * 60_000);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('accepts a custom duration and can resume early', () => {
    render(<NotificationSilenceButton />);
    fireEvent.click(screen.getByRole('button', { name: 'Silence notifications' }));
    fireEvent.change(screen.getByLabelText('Custom duration (minutes)'), { target: { value: '42' } });
    const before = Date.now();
    fireEvent.click(screen.getByRole('button', { name: 'Silence' }));
    expect(readNotificationsSilencedUntil()).toBeGreaterThanOrEqual(before + 42 * 60_000);
    fireEvent.click(screen.getByRole('button', { name: /Notifications silenced until/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Resume notifications' }));
    expect(areNotificationsSilenced()).toBe(false);
    expect(screen.getByRole('button', { name: 'Silence notifications' })).toBeTruthy();
  });

  it.each(['', '0', '-1', '1.5', String(MAX_SILENCE_MINUTES + 1)])('disables invalid custom duration %s', (value) => {
    render(<NotificationSilenceButton />);
    fireEvent.click(screen.getByRole('button', { name: 'Silence notifications' }));
    fireEvent.change(screen.getByLabelText('Custom duration (minutes)'), { target: { value } });
    expect((screen.getByRole('button', { name: 'Silence' }) as HTMLButtonElement).disabled).toBe(true);
    expect(areNotificationsSilenced()).toBe(false);
  });
});
