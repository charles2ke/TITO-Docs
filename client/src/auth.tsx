import { createContext, use, useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Navigate, Outlet, useLocation } from 'react-router';
import type { PublicUser } from '@shared/types';
import { api, errorMessage, onAccountSessionMismatch, setSessionBlocked } from './api';
import { disconnectSession, hasPendingRoomChanges, onSessionExpired, reconnectSession, setCollabUser } from './collab';
import { Dialog } from './components/Dialog';

interface AuthState {
  user: PublicUser | null;
  setUser(user: PublicUser | null): void;
  logout(): Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUserState] = useState<PublicUser | null>(null);
  const originalUser = useRef<PublicUser | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [expired, setExpired] = useState(false);
  const [showSignIn, setShowSignIn] = useState(false);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const setUser = useCallback((next: PublicUser | null) => {
    if (next && originalUser.current && next.id !== originalUser.current.id) {
      setSessionBlocked(true);
      disconnectSession();
      setExpired(true);
      setShowSignIn(true);
      return;
    }
    originalUser.current = next;
    setCollabUser(next);
    setUserState(next);
  }, []);

  useEffect(() => {
    api
      .me()
      .then(({ user: me }) => setUser(me))
      .catch(() => setUser(null))
      .finally(() => setLoaded(true));
  }, [setUser]);

  useEffect(() => onSessionExpired(() => {
    setExpired(true);
    setShowSignIn(true);
  }), []);

  useEffect(() => onAccountSessionMismatch(() => {
    disconnectSession();
    setExpired(true);
    setShowSignIn(true);
  }), []);

  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (expired || hasPendingRoomChanges()) event.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [expired]);

  const signInAgain = async (event: FormEvent) => {
    event.preventDefault();
    if (!user) return;
    setBusy(true);
    setError('');
    try {
      const result = await api.login(user.username, password);
      if (result.user.id !== user.id) throw new Error('Please sign in to the original account.');
      setSessionBlocked(false);
      setUser(result.user);
      setPassword('');
      setExpired(false);
      setShowSignIn(false);
      reconnectSession();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const logout = useCallback(async () => {
    await api.logout().catch(() => undefined);
    // A full reload drops every open collaboration connection, which were authenticated as this user.
    window.location.assign('/login');
  }, []);

  const value = useMemo(() => ({ user, setUser, logout }), [user, setUser, logout]);
  if (!loaded) {
    return (
      <div className="splash" aria-busy="true">
        <div className="spinner" />
      </div>
    );
  }
  return (
    <AuthContext value={value}>
      {expired && (
        <div className="banner banner-warning" role="alert">
          Your session ended. Keep this page open to preserve unsaved edits.
          <button className="btn btn-sm" onClick={() => setShowSignIn(true)}>Sign in</button>
        </div>
      )}
      {children}
      {expired && showSignIn && user && (
        <Dialog title="Sign in again" onClose={() => setShowSignIn(false)}>
          <form className="form" onSubmit={signInAgain}>
            <p className="dialog-message">Sign in as @{user.username} to reconnect. Keep this page open to preserve unsaved edits.</p>
            <label className="field">
              <span>Password</span>
              <input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} required autoFocus />
            </label>
            {error && <p className="form-error" role="alert">{error}</p>}
            <div className="dialog-actions">
              <button className="btn btn-primary" type="submit" disabled={busy}>Sign in</button>
            </div>
          </form>
        </Dialog>
      )}
    </AuthContext>
  );
}

export function useAuth(): AuthState {
  const value = use(AuthContext);
  if (!value) throw new Error('useAuth must be used inside <AuthProvider>');
  return value;
}

/** The signed-in user; only valid below <RequireAuth>. */
export function useUser(): PublicUser {
  const { user } = useAuth();
  if (!user) throw new Error('No signed-in user');
  return user;
}

export function RequireAuth() {
  const { user } = useAuth();
  const location = useLocation();
  if (!user) {
    const next = location.pathname + location.search;
    return <Navigate to={next === '/' ? '/login' : `/login?next=${encodeURIComponent(next)}`} replace />;
  }
  return <Outlet />;
}
