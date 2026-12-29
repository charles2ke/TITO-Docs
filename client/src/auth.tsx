import { createContext, use, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Navigate, Outlet, useLocation } from 'react-router';
import type { CurrentUser } from '@shared/types';
import { api } from './api';
import { REFUSED_NOTICE, setCollabUser, syncPendingRooms } from './collab';
import { ConfirmDialog } from './components/Dialog';
import { useToast } from './components/Toast';
import { forgetAccount, pendingRooms, registerServiceWorker, rememberResponse } from './lib/offline';

interface AuthState {
  user: CurrentUser | null;
  setUser(user: CurrentUser | null): void;
  logout(): Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUserState] = useState<CurrentUser | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const toast = useToast();

  const setUser = useCallback((next: CurrentUser | null) => {
    setCollabUser(next);
    rememberResponse('/auth/me', { user: next });
    setUserState(next);
  }, []);

  useEffect(() => {
    api
      .me()
      .then(({ user: me }) => setUser(me))
      // Nobody is signed in as far as this page knows; what was remembered stays as it is.
      .catch(() => undefined)
      .finally(() => setLoaded(true));
  }, [setUser]);

  const userId = user?.id;
  useEffect(() => {
    if (!userId) return;
    registerServiceWorker();
    const sync = () => void syncPendingRooms();
    sync();
    window.addEventListener('online', sync);
    return () => window.removeEventListener('online', sync);
  }, [userId]);

  useEffect(() => {
    try {
      if (!sessionStorage.getItem(REFUSED_NOTICE)) return;
      sessionStorage.removeItem(REFUSED_NOTICE);
    } catch {
      return;
    }
    toast.show("Some of your changes weren't saved, because your access to the file has changed. This is the current version.", {
      kind: 'error',
      duration: 15_000,
    });
  }, [toast]);

  const signOut = useCallback(async () => {
    try {
      await api.logout();
    } catch (error) {
      // Signing out has to end the session on the server as well.
      toast.error(error);
      return;
    }
    await forgetAccount();
    // A full reload drops every open collaboration connection, which were authenticated as this user.
    window.location.assign('/login');
  }, [toast]);

  const logout = useCallback(async () => {
    if ((await pendingRooms()).length) setConfirmLogout(true);
    else await signOut();
  }, [signOut]);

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
      {children}
      {confirmLogout && (
        <ConfirmDialog
          title="Sign out and lose changes?"
          message="Some changes on this device haven't reached the server yet. Signing out deletes them."
          confirmLabel="Sign out"
          danger
          onConfirm={signOut}
          onClose={() => setConfirmLogout(false)}
        />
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
export function useUser(): CurrentUser {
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
