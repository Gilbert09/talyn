import type { FleetAgent } from './index.js';

export type FleetAccountKind = 'claude_oauth' | 'anthropic_key' | 'codex_oauth' | 'openai_key' | 'antigravity_login' | 'gemini_key';

export interface FleetAccountView {
  id: string;
  agent: FleetAgent;
  kind: FleetAccountKind;
  label: string;
  priority: number;
  needsReauth: boolean;
  held: { until: string | null } | null;
  usage:
    | { fetchedAt: string; windows: { key: string; label: string; usedPercent: number; resetsAt: string | null }[] }
    | { fetchedAt: string; error: string }
    | null;
  over: boolean;
}

/** A Claude sign-in that waits for its pasted code. Never carries the PKCE verifier or state. */
export interface ClaudePendingSignIn {
  expiresAt: string;
  /** Names this sign-in, so a cancel clears only it. Not a secret. Absent on a sign-in an older backend started. */
  signInId?: string;
  /** Set when the sign-in reconnects this account. */
  accountId?: string;
  /** Set when the sign-in adds a new account. */
  newAccount?: boolean;
}

/**
 * A Codex device-code sign-in that waits for the user to enter its code on
 * auth.openai.com. Never carries OpenAI's device id.
 */
export interface CodexDeviceSignIn {
  pollId: string;
  userCode: string;
  verificationUrl: string;
  intervalSec: number;
  expiresAt: string;
  /** Set when the sign-in reconnects this account. */
  accountId?: string;
  /** Set when the sign-in adds a new account. */
  newAccount?: boolean;
}

export type CodexDevicePollStatus = 'pending' | 'complete' | 'expired' | 'denied' | 'failed';

export interface CodexDevicePollResult {
  status: CodexDevicePollStatus;
  /** The account the sign-in added or reconnected, on `complete`. */
  accountId?: string;
  /** What went wrong, on `denied` or `failed`. */
  error?: string;
  /** Set when OpenAI asked to poll less often: the new interval to poll at. */
  intervalSec?: number;
}

export interface FleetAccountsResponse {
  accounts: FleetAccountView[];
  switchAtPercent: number;
  active: Record<FleetAgent, string | null>;
  /** Absent on an older backend. */
  claudePending?: ClaudePendingSignIn | null;
  /** Absent on an older backend. */
  codexDevicePending?: CodexDeviceSignIn | null;
}
