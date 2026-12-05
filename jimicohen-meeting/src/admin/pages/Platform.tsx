/**
 * /admin/platform on Jimi's dashboard only: treely.si as a whole. The Stripe keys (pasted here, sealed on
 * the server, never shown again), the free code, whether sign-ups are open, and every account with a way to
 * switch one off.
 */
import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { ExternalLink, TreePine } from 'lucide-react';
import type { PlatformAccountRow, PlatformInfo, PlatformSettingsView } from '../../../shared/types';
import { ApiFailure, errorMessage, getPlatformAccounts, getPlatformAdmin, savePlatformAdmin, setAccountDisabled, type PlatformAdminUpdate } from '../../lib/api';
import { Badge, Button, Field, Input, LoadingBlock, Switch, useToast } from '../../ui';
import { CopyField } from '../components/x/bits';
import { Notice, Page, PageHeader, Section } from '../components/Page';

const DATE = new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
const number = (n: number): string => new Intl.NumberFormat('en-US').format(n);

const PLAN_WORDS: Record<PlatformAccountRow['plan'], string> = {
  free_code: 'Free (code)',
  active: 'Paying',
  past_due: 'Payment due',
  canceled: 'Ended',
  pending: 'No plan yet',
};

export default function PlatformPage() {
  const toast = useToast();
  const [view, setView] = useState<PlatformSettingsView | null>(null);
  const [accounts, setAccounts] = useState<PlatformAccountRow[] | null>(null);
  const [trees, setTrees] = useState<PlatformInfo['trees'] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [secretKey, setSecretKey] = useState('');
  const [webhookSecret, setWebhookSecret] = useState('');
  const [priceId, setPriceId] = useState('');
  const [code, setCode] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [v, a] = await Promise.all([getPlatformAdmin(), getPlatformAccounts()]);
      setView(v);
      setPriceId(v.stripe.priceId);
      setCode(v.freeCode.code);
      setAccounts(a.accounts);
      setTrees(a.trees);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const save = async (what: string, update: PlatformAdminUpdate, done: string) => {
    setSaving(what);
    setFieldErrors({});
    try {
      const next = await savePlatformAdmin(update);
      setView(next);
      setPriceId(next.stripe.priceId);
      setCode(next.freeCode.code);
      if (what === 'stripe') {
        setSecretKey('');
        setWebhookSecret('');
      }
      toast.success(done);
    } catch (e) {
      if (e instanceof ApiFailure && e.fields) setFieldErrors(e.fields);
      else toast.error(errorMessage(e));
    } finally {
      setSaving(null);
    }
  };

  const saveStripe = (e: FormEvent) => {
    e.preventDefault();
    const stripe: NonNullable<PlatformAdminUpdate['stripe']> = { priceId: priceId.trim() };
    if (secretKey.trim()) stripe.secretKey = secretKey.trim();
    if (webhookSecret.trim()) stripe.webhookSecret = webhookSecret.trim();
    void save('stripe', { stripe }, 'Stripe settings saved');
  };

  const toggleAccount = async (row: PlatformAccountRow) => {
    setSaving(row.id);
    try {
      const next = await setAccountDisabled(row.id, !row.disabled);
      setAccounts((list) => list?.map((a) => (a.id === next.id ? next : a)) ?? null);
      toast.success(next.disabled ? `${next.name}'s account is switched off` : `${next.name}'s account is on again`);
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setSaving(null);
    }
  };

  if (!view) {
    return (
      <Page>
        <PageHeader title="Platform" />
        {error ? <Notice tone="danger">{error}</Notice> : <LoadingBlock label="Loading the platform" minHeight="30vh" />}
      </Page>
    );
  }

  return (
    <Page>
      <PageHeader title="Platform" description="Everyone who signed up for a booking page of their own at treely.si, and how they pay." />

      {trees ? (
        <section className="adm-panel pl-trees" aria-label="Trees">
          <TreePine size={26} aria-hidden="true" />
          <p>
            <strong>{number(trees.thisMonth)}</strong> trees pledged this month, <strong>{number(trees.total)}</strong> so far, from {trees.payingAccounts} paying {trees.payingAccounts === 1 ? 'account' : 'accounts'}.
          </p>
        </section>
      ) : null}

      <Section
        title="Stripe"
        description="Plans are paid through Stripe. Paste the keys from your Stripe dashboard here. They are stored encrypted and never shown again."
      >
        <form className="pl-form" onSubmit={saveStripe} noValidate>
          <Field label="Secret key" error={fieldErrors['stripe.secretKey']} hint={view.stripe.secretKeySet ? `Saved: ${view.stripe.secretKeyHint}${view.stripe.testMode ? ' (test mode)' : ''}. Paste a new one to replace it.` : 'Starts with sk_live_ (or sk_test_ to try things out).'}>
            <Input type="password" value={secretKey} onChange={(e) => setSecretKey(e.target.value)} autoComplete="off" spellCheck={false} placeholder={view.stripe.secretKeySet ? 'Saved' : 'sk_live_...'} />
          </Field>
          <Field label="Webhook signing secret" error={fieldErrors['stripe.webhookSecret']} hint={view.stripe.webhookSecretSet ? 'Saved. Paste a new one to replace it.' : 'Starts with whsec_. Stripe shows it once you add the endpoint below.'}>
            <Input type="password" value={webhookSecret} onChange={(e) => setWebhookSecret(e.target.value)} autoComplete="off" spellCheck={false} placeholder={view.stripe.webhookSecretSet ? 'Saved' : 'whsec_...'} />
          </Field>
          <Field label="Price id (optional)" error={fieldErrors['stripe.priceId']} hint="Leave it empty and plans are $9 a month. Or create a product in Stripe and paste its price id here.">
            <Input value={priceId} onChange={(e) => setPriceId(e.target.value)} autoComplete="off" spellCheck={false} placeholder="price_..." />
          </Field>
          <div className="pl-form__row">
            <Button type="submit" variant="primary" loading={saving === 'stripe'}>
              Save Stripe settings
            </Button>
          </div>
        </form>
        <div className="pl-webhook">
          <p className="adm-panel__desc">In Stripe, add a webhook endpoint with this address, and choose these five events:</p>
          <CopyField value={view.webhookUrl} label="Webhook address for Stripe" />
          <ul className="pl-events">
            {view.webhookEvents.map((e) => (
              <li key={e}>
                <code>{e}</code>
              </li>
            ))}
          </ul>
        </div>
      </Section>

      <Section title="Free code" description="Anyone who types this code when they sign up gets their page for free, forever. Capitals do not matter.">
        <div className="pl-form">
          <Switch
            checked={view.freeCode.enabled}
            onChange={(on) => void save('code-on', { freeCode: { enabled: on } }, on ? 'The free code works again' : 'The free code is switched off')}
            label="The free code works"
            labelSide="start"
            disabled={saving !== null}
          />
          <Field label="The code" error={fieldErrors['freeCode.code']}>
            <Input value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" spellCheck={false} />
          </Field>
          <div className="pl-form__row">
            <Button variant="secondary" onClick={() => void save('code', { freeCode: { code } }, 'Code saved')} loading={saving === 'code'} disabled={code.trim() === view.freeCode.code}>
              Save code
            </Button>
          </div>
        </div>
      </Section>

      <Section title="Sign-ups" description="Switch this off to stop new accounts for a while. Everyone who has one carries on as before.">
        <Switch
          checked={view.signupsOpen}
          onChange={(on) => void save('signups', { signupsOpen: on }, on ? 'Sign-ups are open' : 'Sign-ups are closed')}
          label="Anyone can sign up"
          labelSide="start"
          disabled={saving !== null}
        />
      </Section>

      <section className="adm-panel" aria-labelledby="pl-accounts">
        <div className="adm-panel__head">
          <div>
            <h2 className="adm-panel__title" id="pl-accounts">
              Accounts
            </h2>
            <p className="adm-panel__desc">{accounts && accounts.length > 0 ? `${accounts.length} so far.` : 'Nobody has signed up yet.'}</p>
          </div>
        </div>
        {accounts && accounts.length > 0 ? (
          <div className="pl-table-wrap">
            <table className="pl-table">
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Address</th>
                  <th scope="col">Email</th>
                  <th scope="col">Plan</th>
                  <th scope="col">Created</th>
                  <th scope="col">Trees</th>
                  <th scope="col">
                    <span className="u-vh">Switch off</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {accounts.map((a) => (
                  <tr key={a.id}>
                    <td>{a.name}</td>
                    <td>
                      <a href={a.url} target="_blank" rel="noopener noreferrer">
                        /{a.slug} <ExternalLink size={13} aria-hidden="true" />
                      </a>
                    </td>
                    <td className="pl-table__email">{a.email}</td>
                    <td>
                      <Badge tone={a.disabled ? 'danger' : a.plan === 'active' || a.plan === 'free_code' ? 'success' : a.plan === 'past_due' ? 'warning' : 'neutral'}>{a.disabled ? 'Switched off' : PLAN_WORDS[a.plan]}</Badge>
                      {!a.verified ? <span className="pl-table__note">Email not confirmed</span> : null}
                    </td>
                    <td>{DATE.format(new Date(a.createdAt))}</td>
                    <td>{number(a.trees)}</td>
                    <td>
                      <Button size="sm" variant={a.disabled ? 'secondary' : 'ghost'} onClick={() => void toggleAccount(a)} loading={saving === a.id} aria-label={`${a.disabled ? 'Switch on' : 'Switch off'} ${a.name}'s account`}>
                        {a.disabled ? 'Switch on' : 'Switch off'}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </section>
    </Page>
  );
}
