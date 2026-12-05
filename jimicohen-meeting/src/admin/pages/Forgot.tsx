import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { MailCheck } from 'lucide-react';
import { errorMessage, getForgotOptions, requestResetLink } from '../../lib/api';
import { IS_ACCOUNT } from '../../lib/mount';
import { Button, Field, Input } from '../../ui';
import { AuthLayout } from '../components/AuthLayout';
import { Notice } from '../components/Page';
import Setup from './Setup';

type View =
  | { step: 'checking' }
  | { step: 'ask' }
  | { step: 'sending' }
  | { step: 'sent'; message: string }
  | { step: 'no-email' }
  | { step: 'code' }
  | { step: 'failed'; message: string };

/**
 * "Forgot your password?" from the sign-in screen. Asks for the owner's email address and sends a link to
 * it when it is one of theirs (their own email or a connected Google account); the page says the same
 * whatever happens. When this site cannot send email at all, it
 * says so and shows the setup code way instead, which also stays one tap away after a link was sent.
 */
export default function Forgot({ onDone, onBack }: { onDone: () => void; onBack: () => void }) {
  const [view, setView] = useState<View>({ step: 'checking' });
  const [email, setEmail] = useState('');
  const [emailError, setEmailError] = useState<string | null>(null);
  const started = useRef(false);

  const send = async () => {
    const typed = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(typed)) {
      setEmailError('Enter the email address you use for this dashboard.');
      setView({ step: 'ask' });
      return;
    }
    setEmailError(null);
    setView({ step: 'sending' });
    try {
      const { message } = await requestResetLink(typed);
      setView({ step: 'sent', message });
    } catch (err) {
      setView({ step: 'failed', message: errorMessage(err) });
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void send();
  };

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    getForgotOptions()
      .then(({ byEmail }) => setView({ step: byEmail ? 'ask' : 'no-email' }))
      .catch((err: unknown) => setView({ step: 'failed', message: errorMessage(err) }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // An account on treely.si has no setup code: its password comes back by email only.
  if (view.step === 'no-email' && IS_ACCOUNT) {
    return (
      <AuthLayout eyebrow="Forgot your password" title="Email is not working right now" description="We cannot send you a link at the moment.">
        <div className="adm-auth__fields">
          <Notice tone="warning">Please try again in a little while.</Notice>
          <Button variant="link" onClick={onBack}>
            Back to sign in
          </Button>
        </div>
      </AuthLayout>
    );
  }
  if (view.step === 'no-email') {
    return (
      <Setup
        mode="reset"
        onDone={onDone}
        onBack={onBack}
        notice={
          <Notice tone="warning" title="Email is not set up here">
            So we cannot send you a link. Use a setup code instead, as below.
          </Notice>
        }
      />
    );
  }
  if (view.step === 'code') return <Setup mode="reset" onDone={onDone} onBack={onBack} />;

  const busy = view.step === 'checking' || view.step === 'sending';
  const useCode = IS_ACCOUNT ? null : (
    <Button variant="link" onClick={() => setView({ step: 'code' })} disabled={busy}>
      Can't get the email? Use a setup code instead
    </Button>
  );

  if (view.step === 'failed') {
    return (
      <AuthLayout eyebrow="Forgot your password" title="That did not work" description="We could not ask for a link just now.">
        <div className="adm-auth__fields">
          <Notice tone="danger">{view.message}</Notice>
          <Button variant="primary" size="lg" block onClick={() => void send()}>
            Try again
          </Button>
          {useCode}
          <Button variant="link" onClick={onBack}>
            Back to sign in
          </Button>
        </div>
      </AuthLayout>
    );
  }

  if (view.step === 'ask' || view.step === 'checking' || (view.step === 'sending' && !email)) {
    return (
      <AuthLayout eyebrow="Forgot your password" title="Get a link by email" description="Enter your email address and we will send you a link to choose a new password.">
        <form className="adm-auth__fields" onSubmit={submit} noValidate aria-busy={view.step === 'checking'}>
          <Field label="Your email" error={emailError}>
            <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" inputMode="email" size="lg" autoFocus placeholder="you@example.com" />
          </Field>
          <Button type="submit" variant="primary" size="lg" block iconLeft={<MailCheck size={18} />} disabled={view.step === 'checking'}>
            Email me a link
          </Button>
          {useCode}
          <Button variant="link" onClick={onBack}>
            Back to sign in
          </Button>
        </form>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout
      eyebrow="Forgot your password"
      title="Check your email"
      description={view.step === 'sent' ? view.message : 'Sending you a link to choose a new password.'}
    >
      <div className="adm-auth__fields" aria-busy={busy}>
        {view.step === 'sent' ? (
          <Notice tone="info" title="Open the link in the email">
            We sent it to {email.trim()}, if that is the address on this dashboard: your own email or a Google account you connected. It works once, for 30 minutes. Asking again sends a new link and the old one stops working.
          </Notice>
        ) : null}
        <Button variant="secondary" size="lg" block loading={busy} loadingLabel="Sending" iconLeft={<MailCheck size={18} />} onClick={() => void send()}>
          Send another link
        </Button>
        <Button variant="link" onClick={() => setView({ step: 'ask' })} disabled={busy}>
          Use a different email
        </Button>
        {useCode}
        <Button variant="link" onClick={onBack} disabled={busy}>
          Back to sign in
        </Button>
      </div>
    </AuthLayout>
  );
}
