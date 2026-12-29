import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../api';
import { FullPageSpinner, Logo } from '../components/ui';

function Card({ title, error, onSubmit, children }: { title: string; error?: string; onSubmit?: () => Promise<void>; children: ReactNode }) {
  return (
    <main className="auth-page">
      <form
        className="auth-card"
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          void onSubmit?.();
        }}
      >
        <div className="auth-brand">
          <Logo size={44} />
          <span>TitoDocs</span>
        </div>
        <h1>{title}</h1>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        {children}
        <p className="auth-switch">
          <Link to="/login">Back to sign in</Link>
        </p>
      </form>
    </main>
  );
}

export function ForgotPasswordPage() {
  const [emailReset, setEmailReset] = useState<boolean | null>(null);
  const [account, setAccount] = useState('');
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api.config().then(
      (config) => setEmailReset(config.emailReset),
      (caught) => {
        setError(errorMessage(caught));
        setEmailReset(false);
      },
    );
  }, []);

  if (emailReset === null) return <FullPageSpinner />;
  if (!emailReset) {
    return (
      <Card title="Forgot your password?" error={error}>
        {!error && <p>This server can’t send email. Ask its admin for a link to choose a new password.</p>}
      </Card>
    );
  }
  if (sent) {
    return (
      <Card title="Check your email">
        <p role="status">
          If that account exists and has an email address, a link to choose a new password is on its way. It works for an
          hour. If nothing arrives, ask the server admin for a link.
        </p>
      </Card>
    );
  }
  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      await api.forgotPassword(account);
      setSent(true);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title="Forgot your password?" error={error} onSubmit={submit}>
      <p className="muted">We’ll email you a link to choose a new one.</p>
      <label className="field">
        <span>Username or email</span>
        <input autoComplete="username" value={account} onChange={(event) => setAccount(event.target.value)} maxLength={254} required autoFocus />
      </label>
      <button className="btn btn-primary btn-block" type="submit" disabled={busy}>
        Send link
      </button>
    </Card>
  );
}

export function ResetPasswordPage() {
  // The token is in the URL's fragment, which browsers don't send to servers.
  const [token] = useState(() => window.location.hash.slice(1));
  const [username, setUsername] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api.checkResetToken(token || '-').then(
      (result) => setUsername(result.username),
      (caught) => setError(errorMessage(caught)),
    );
  }, [token]);

  if (done) {
    return (
      <Card title="Password changed">
        <p role="status">You’ve been signed out everywhere. Sign in with your new password.</p>
      </Card>
    );
  }
  if (username === null) {
    return error ? <Card title="Choose a new password" error={error}>{null}</Card> : <FullPageSpinner />;
  }
  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      await api.resetPassword(token, password);
      setDone(true);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title="Choose a new password" error={error} onSubmit={submit}>
      <label className="field">
        <span>Username</span>
        <input autoComplete="username" value={username} readOnly />
      </label>
      <label className="field">
        <span>New password (at least 8 characters)</span>
        <input
          type="password"
          autoComplete="new-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          minLength={8}
          maxLength={200}
          required
          autoFocus
        />
      </label>
      <button className="btn btn-primary btn-block" type="submit" disabled={busy}>
        Change password
      </button>
    </Card>
  );
}
