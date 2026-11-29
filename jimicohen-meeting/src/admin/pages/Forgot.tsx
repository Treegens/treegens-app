import { useEffect, useRef, useState } from 'react';
import { MailCheck } from 'lucide-react';
import { errorMessage, getForgotOptions, requestResetLink } from '../../lib/api';
import { Button } from '../../ui';
import { AuthLayout } from '../components/AuthLayout';
import { Notice } from '../components/Page';
import Setup from './Setup';

type View =
  | { step: 'checking' }
  | { step: 'sending' }
  | { step: 'sent'; message: string }
  | { step: 'no-email' }
  | { step: 'code' }
  | { step: 'failed'; message: string };

/**
 * "Forgot your password?" from the sign-in screen. Asks for nothing: a link goes to the owner's address on
 * file at once, and the page says the same whatever happens. When this site cannot send email at all, it
 * says so and shows the setup code way instead, which also stays one tap away after a link was sent.
 */
export default function Forgot({ onDone, onBack }: { onDone: () => void; onBack: () => void }) {
  const [view, setView] = useState<View>({ step: 'checking' });
  const started = useRef(false);

  const send = async () => {
    setView({ step: 'sending' });
    try {
      const { message } = await requestResetLink();
      setView({ step: 'sent', message });
    } catch (err) {
      setView({ step: 'failed', message: errorMessage(err) });
    }
  };

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    getForgotOptions()
      .then(({ byEmail }) => (byEmail ? send() : setView({ step: 'no-email' })))
      .catch((err: unknown) => setView({ step: 'failed', message: errorMessage(err) }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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
  const useCode = (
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

  return (
    <AuthLayout
      eyebrow="Forgot your password"
      title="Check your email"
      description={view.step === 'sent' ? view.message : 'Sending you a link to choose a new password.'}
    >
      <div className="adm-auth__fields" aria-busy={busy}>
        {view.step === 'sent' ? (
          <Notice tone="info" title="Open the link in the email">
            It goes to the address your booking notices go to. It works once, for 30 minutes, and then you choose a new password. Asking again sends a new link and the old one stops working.
          </Notice>
        ) : null}
        <Button variant="secondary" size="lg" block loading={busy} loadingLabel="Sending" iconLeft={<MailCheck size={18} />} onClick={() => void send()}>
          Send another link
        </Button>
        {useCode}
        <Button variant="link" onClick={onBack} disabled={busy}>
          Back to sign in
        </Button>
      </div>
    </AuthLayout>
  );
}
