export const ANTIGRAVITY_STATE_PATHS = [
  '.gemini/antigravity-cli/antigravity-oauth-token',
  '.config/antigravity/credential-user-scope',
] as const;

export interface GoogleState {
  files: { path: (typeof ANTIGRAVITY_STATE_PATHS)[number]; contentB64: string }[];
}

export const ANTIGRAVITY_SESSIONS_ONLY = 'Antigravity supports sessions only. Select Claude or Codex for tasks, schedules, automations, and code review.';

export function antigravityAuthenticationRequired(text: string): boolean {
  return /\bAuthentication required\b|\bauthentication failed or timed out\b/i.test(text);
}

export type AntigravityLoginStage =
  | 'starting_box' | 'starting_cli' | 'waiting_for_url' | 'ready'
  | 'saving' | 'connected' | 'failed' | 'canceled';

export interface AntigravityLoginStatus {
  stage: AntigravityLoginStage;
  startedAt: number;
  url?: string;
  error?: string;
  accountId?: string;
}

export interface AntigravityLoginStart {
  loginId: string;
  stage: 'starting_box';
}

export interface AntigravityLoginComplete {
  stage: 'saving';
}
