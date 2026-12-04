import { useCallback, useState, type ReactNode } from 'react';
import { useAuth } from '../components/auth/AuthProvider';
import { LoginScreen } from '../components/auth/LoginScreen';
import { StartingSpinner } from '../components/StartingSpinner';
import { OpenSession } from './OpenSession';

/**
 * Gate for the public links Talyn writes into pull requests. A signed-in
 * visitor goes straight to the handler. A signed-out one sees the landing
 * panel, which loads no private data. A session link first tries the desktop
 * app, because a desktop user is often not signed in to the browser; the
 * landing replaces only the browser fallback.
 */
export function OpenLink({ kind, children }: { kind: 'session' | 'task'; children: ReactNode }) {
  const { session, loading } = useAuth();
  const [desktopMissed, setDesktopMissed] = useState(false);
  // Stable, so OpenSession's effect does not try the desktop app again on a re-render.
  const missDesktop = useCallback(() => setDesktopMissed(true), []);
  if (loading) return <StartingSpinner />;
  if (session) return children;
  if (kind === 'session' && !desktopMissed) return <OpenSession onBrowserFallback={missDesktop} />;
  return <LoginScreen openLinkKind={kind} />;
}
