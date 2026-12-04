import { useEffect, useRef, useState } from 'react';
import { useAuth } from './AuthProvider';
import { isSupabaseConfigured } from '../../lib/supabase';
import { trackEvent } from '../../lib/analytics';
import { BlinkingOwl } from '../widgets/BlinkingOwl';

export function LoginScreen({ openLinkKind }: { openLinkKind?: 'session' | 'task' }) {
  const { signInWithGitHub } = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const configured = isSupabaseConfigured();
  const viewedKind = useRef<typeof openLinkKind>(undefined);

  // The counterpart to the desktop's: `app_opened` says the client started,
  // this says the sign-in screen was actually drawn, and `signin_clicked`
  // says it was acted on. Without the middle one, every abandoned launch
  // reads the same as one that never painted.
  useEffect(() => {
    trackEvent('login_screen_viewed', { configured });
  }, [configured]);

  useEffect(() => {
    if (!openLinkKind || viewedKind.current === openLinkKind) return;
    viewedKind.current = openLinkKind;
    trackEvent('open_link_landing_viewed', { kind: openLinkKind });
  }, [openLinkKind]);

  async function onClick() {
    setError(null);
    setBusy(true);
    if (openLinkKind) trackEvent('signin_clicked', { source: 'open_link' });
    else trackEvent('signin_clicked');
    const res = await signInWithGitHub();
    if (res.error) setError(res.error);
    setBusy(false);
  }

  return (
    <div className="flex items-center justify-center min-h-screen bg-background p-4">
      <div className="w-full max-w-sm p-8 space-y-6 rounded-lg border bg-card shadow-sm">
        <div className="text-center space-y-2">
          <div className="flex justify-center pb-1">
            <BlinkingOwl />
          </div>
          <h1 className="font-display text-2xl font-semibold tracking-tight">
            {openLinkKind ? 'This pull request was opened by a Talyn session' : 'Talyn'}
          </h1>
          <p className="text-sm text-muted-foreground">
            {openLinkKind
              ? 'Talyn runs Claude Code or Codex in cloud sandboxes on your own subscription. It opens the pull request, fixes failing checks and merges it when it is ready.'
              : 'Sign in to continue. Your tasks, workspaces, and connections stay on your account.'}
          </p>
        </div>

        {!configured && (
          <div className="p-3 rounded-md border border-destructive/50 bg-destructive/10 text-sm text-destructive">
            Supabase isn't configured in this build. Set{' '}
            <code>VITE_TALYN_SUPABASE_URL</code> and{' '}
            <code>VITE_TALYN_SUPABASE_ANON_KEY</code> and redeploy.
          </div>
        )}

        <button
          type="button"
          className="w-full inline-flex items-center justify-center gap-2 rounded-md bg-primary text-primary-foreground px-4 py-2 text-sm font-medium hover:bg-primary/90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:opacity-50 disabled:cursor-not-allowed"
          onClick={onClick}
          disabled={busy || !configured}
        >
          {busy ? 'Opening browser…' : openLinkKind ? 'Sign in to open the session' : 'Sign in with GitHub'}
        </button>

        {openLinkKind && (
          <a
            className="block rounded-sm text-sm text-primary underline underline-offset-4 text-center hover:text-primary/80 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            href={`https://www.talyn.dev/?utm_source=talyn_app&utm_medium=pr_footer&utm_campaign=open_${openLinkKind}_link`}
            onClick={() => trackEvent('open_link_learn_more_clicked', { kind: openLinkKind })}
          >
            New to Talyn? See how it works
          </a>
        )}

        {error && (
          <div className="text-sm text-destructive">{error}</div>
        )}

        <p className="text-xs text-muted-foreground text-center">
          A browser window will open to authenticate you. You'll be returned to Talyn automatically.
        </p>
      </div>
    </div>
  );
}
