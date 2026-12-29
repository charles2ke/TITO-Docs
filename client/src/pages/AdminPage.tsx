import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import type { AdminUser } from '@shared/types';
import { api, errorMessage } from '../api';
import { useUser } from '../auth';
import { UserMenu } from '../components/AppHeader';
import { ConfirmDialog, Dialog } from '../components/Dialog';
import { useToast } from '../components/Toast';
import { FullPageSpinner, Logo } from '../components/ui';
import { formatBytes, formatTime } from '../lib/util';
import { NotFound } from './FileGate';

export default function AdminPage() {
  const me = useUser();
  const toast = useToast();
  const [users, setUsers] = useState<AdminUser[] | null>(null);
  const [error, setError] = useState('');
  const [disabling, setDisabling] = useState<AdminUser | null>(null);
  const [link, setLink] = useState<{ user: AdminUser; url: string } | null>(null);

  useEffect(() => {
    if (!me.admin) return;
    api.adminUsers().then(
      (result) => setUsers(result.users),
      (caught) => setError(errorMessage(caught)),
    );
  }, [me.admin]);

  if (!me.admin) return <NotFound message="This page does not exist." />;

  const update = async (user: AdminUser, patch: { disabled?: boolean; admin?: boolean }) => {
    try {
      setUsers((await api.adminUpdateUser(user.id, patch)).users);
    } catch (caught) {
      toast.error(caught);
    }
  };
  const makeLink = async (user: AdminUser) => {
    try {
      const [{ token }, config] = await Promise.all([api.adminResetLink(user.id), api.config().catch(() => null)]);
      const publicUrl = config?.publicUrl ?? window.location.origin;
      setLink({ user, url: `${publicUrl.replace(/\/+$/, '')}/reset-password#${token}` });
    } catch (caught) {
      toast.error(caught);
    }
  };

  return (
    <div>
      <header className="home-header">
        <Link to="/" className="home-brand">
          <Logo size={36} /> TitoDocs
        </Link>
        <span style={{ flex: 1 }} />
        <UserMenu />
      </header>
      <main className="admin-page">
        <h1>Admin</h1>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        {!users && !error && <FullPageSpinner />}
        {users && (
          <>
            <p className="muted">
              {users.length} {users.length === 1 ? 'account' : 'accounts'} using{' '}
              {formatBytes(users.reduce((sum, user) => sum + user.storage, 0))}
            </p>
            <div className="admin-table-wrap">
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>Account</th>
                    <th>Email</th>
                    <th>Last sign-in</th>
                    <th className="number">Files</th>
                    <th className="number">Storage</th>
                    <th>Status</th>
                    <th aria-label="Actions" />
                  </tr>
                </thead>
                <tbody>
                  {users.map((user) => (
                    <tr key={user.id} data-testid={`admin-user-${user.username}`}>
                      <td>
                        {user.displayName} <span className="muted">@{user.username}</span>
                      </td>
                      <td>{user.email ?? <span className="muted">None</span>}</td>
                      <td>{user.lastSignIn ? formatTime(user.lastSignIn) : <span className="muted">No open session</span>}</td>
                      <td className="number">{user.files}</td>
                      <td className="number">{formatBytes(user.storage)}</td>
                      <td>{user.disabled ? 'Disabled' : user.admin ? 'Admin' : 'Active'}</td>
                      <td>
                        {user.id !== me.id && (
                          <div className="admin-actions">
                            {!user.disabled && (
                              <button className="btn btn-sm" onClick={() => void makeLink(user)}>
                                Reset link
                              </button>
                            )}
                            <button className="btn btn-sm" onClick={() => void update(user, { admin: !user.admin })}>
                              {user.admin ? 'Remove admin' : 'Make admin'}
                            </button>
                            <button
                              className="btn btn-sm"
                              onClick={() => (user.disabled ? void update(user, { disabled: false }) : setDisabling(user))}
                            >
                              {user.disabled ? 'Enable' : 'Disable'}
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </main>
      {disabling && (
        <ConfirmDialog
          title={`Disable ${disabling.displayName}?`}
          message="They’ll be signed out everywhere and can’t sign in until you enable the account again. Their files stay, and people they shared them with can still open them."
          confirmLabel="Disable"
          danger
          onConfirm={() => update(disabling, { disabled: true })}
          onClose={() => setDisabling(null)}
        />
      )}
      {link && (
        <Dialog title={`Reset link for ${link.user.displayName}`} onClose={() => setLink(null)}>
          <p className="dialog-message">
            Send this link to them privately: anyone who has it can take over the account. It works once, for 24 hours, and
            replaces earlier links. Their current password works until then.
          </p>
          <label className="field">
            <span>Link</span>
            <input readOnly autoFocus value={link.url} onFocus={(event) => event.target.select()} />
          </label>
        </Dialog>
      )}
    </div>
  );
}
