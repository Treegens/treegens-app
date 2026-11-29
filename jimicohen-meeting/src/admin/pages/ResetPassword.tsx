import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ArrowRight } from 'lucide-react';
import { useLocation } from 'react-router-dom';
import { ApiFailure, checkResetLink, errorMessage, resetWithLink } from '../../lib/api';
import { Button, Field, LoadingBlock } from '../../ui';
import { AuthLayout, PasswordInput } from '../components/AuthLayout';
import { Notice } from '../components/Page';

const MIN_PASSWORD = 10;

/**
 * The page a reset link opens: /admin/reset?t=<token>. Checks the link first, then asks for a new password.
 * Saving signs this browser in (every other one is signed out) and opens the dashboard.
 */
export default function ResetPassword({ onDone, onBack }: { onDone: () => void; onBack: () => void }) {
  const location = useLocation();
  const [token] = useState(() => new URLSearchParams(location.search).get('t') ?? '');
  const [state, setState] = useState<'checking' | 'ready' | 'ended' | 'unreachable'>(token ? 'checking' : 'ended');
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [fields, setFields] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const checked = useRef(false);

  useEffect(() => {
    if (!token || checked.current) return;
    checked.current = true;
    checkResetLink(token).then(
      (valid) => setState(valid ? 'ready' : 'ended'),
      (err: unknown) => {
        setFormError(errorMessage(err));
        setState('unreachable');
      },
    );
  }, [token]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const next: Record<string, string> = {};
    if (password.length < MIN_PASSWORD) next.password = `Use at least ${MIN_PASSWORD} characters.`;
    else if (repeat !== password) next.repeat = 'The two passwords do not match.';
    setFields(next);
    setFormError(null);
    if (Object.keys(next).length) return;
    setBusy(true);
    try {
      await resetWithLink(token, password);
      onDone();
    } catch (err) {
      const failure = err instanceof ApiFailure ? err : null;
      if (failure?.status === 410) setState('ended');
      else if (failure?.fields?.password) setFields({ password: failure.fields.password });
      else setFormError(errorMessage(err));
      setBusy(false);
    }
  };

  if (state === 'checking') return <LoadingBlock label="Opening your link" minHeight="100dvh" />;

  if (state === 'ended' || state === 'unreachable') {
    return (
      <AuthLayout
        eyebrow="Forgot your password"
        title={state === 'ended' ? 'This link has ended' : 'This link could not be checked'}
        description={
          state === 'ended'
            ? 'It was already used, a newer link replaced it, or its 30 minutes are over. Ask for a new one on the sign-in page.'
            : 'Please try again in a moment.'
        }
      >
        <div className="adm-auth__fields">
          {state === 'unreachable' && formError ? <Notice tone="danger">{formError}</Notice> : null}
          <Button variant="primary" size="lg" block onClick={onBack} iconRight={<ArrowRight size={18} />}>
            Go to sign in
          </Button>
        </div>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout
      eyebrow="Forgot your password"
      title="Choose a new password"
      description="Your meetings, settings and connections stay as they are. Every other device is signed out once you save."
    >
      <form className="adm-auth__fields" onSubmit={submit} noValidate>
        {formError ? <Notice tone="danger">{formError}</Notice> : null}
        <Field label="New password" error={fields.password} hint={`At least ${MIN_PASSWORD} characters. A short sentence works well.`}>
          <PasswordInput value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" size="lg" autoFocus />
        </Field>
        <Field label="Repeat password" error={fields.repeat}>
          <PasswordInput value={repeat} onChange={(e) => setRepeat(e.target.value)} autoComplete="new-password" size="lg" />
        </Field>
        <Button type="submit" variant="primary" size="lg" block loading={busy} loadingLabel="Saving" iconRight={<ArrowRight size={18} />}>
          Save my new password
        </Button>
      </form>
    </AuthLayout>
  );
}
