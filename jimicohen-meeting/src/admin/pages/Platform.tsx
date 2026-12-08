/**
 * /admin/platform on Jimi's dashboard only: treely.si as a whole. The Stripe keys (pasted here, sealed on
 * the server, never shown again), the free code, whether sign-ups are open, and every account with a way to
 * switch one off.
 */
import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { ExternalLink, Sprout } from 'lucide-react';
import type { PlatformAccountRow, PlatformSettingsView, PlatformTrees } from '../../../shared/types';
import { ApiFailure, errorMessage, getAccountPreview, getPlatformAccounts, getPlatformAdmin, savePlatformAdmin, setAccountApproval, setAccountDisabled, type AccountPreview, type PlatformAdminUpdate } from '../../lib/api';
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
  const [trees, setTrees] = useState<PlatformTrees | null>(null);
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

  const decide = async (row: PlatformAccountRow, approval: 'approved' | 'rejected') => {
    setSaving(`${row.id}:${approval}`);
    try {
      const next = await setAccountApproval(row.id, approval);
      setAccounts((list) => list?.map((a) => (a.id === next.id ? next : a)) ?? null);
      toast.success(approval === 'approved' ? `${next.name}'s page is live` : `${next.name}'s account is rejected`, approval === 'approved' ? 'We emailed them to say so.' : 'Their page is closed.');
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setSaving(null);
    }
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

      <WaitingList accounts={accounts?.filter(isWaiting) ?? []} saving={saving} onDecide={decide} />

      {trees ? (
        <section className="adm-panel pl-trees" aria-label="Trees">
          <Sprout size={26} aria-hidden="true" />
          <p>
            <strong data-testid="platform-trees-total">{number(trees.total)}</strong> {trees.total === 1 ? 'tree' : 'trees'} to plant so far, one for every meeting that was attended, on every account and your own. <strong>{number(trees.thisMonth)}</strong> counted this month.
            {trees.pledgedBefore > 0 ? ` Before this, paid months pledged ${number(trees.pledgedBefore)} trees (90 a month). That number no longer grows.` : ''}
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
            <p className="adm-panel__desc">{accounts && accounts.length > 0 ? `${accounts.length} so far, ${accounts.filter(isWaiting).length} waiting for approval.` : 'Nobody has signed up yet.'}</p>
          </div>
        </div>
        {accounts && accounts.some((a) => !isWaiting(a)) ? (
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
                  <th scope="col">Approval</th>
                  <th scope="col">
                    <span className="u-vh">Switch off</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {accounts.filter((a) => !isWaiting(a)).map((a) => (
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
                      <Badge tone={APPROVAL_TONE[a.approval]}>{APPROVAL_WORDS[a.approval]}</Badge>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => void decide(a, a.approval === 'approved' ? 'rejected' : 'approved')}
                        loading={saving === `${a.id}:${a.approval === 'approved' ? 'rejected' : 'approved'}`}
                        aria-label={`${a.approval === 'approved' ? 'Reject' : 'Approve'} ${a.name}'s account`}
                      >
                        {a.approval === 'approved' ? 'Reject' : 'Approve'}
                      </Button>
                    </td>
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

const APPROVAL_WORDS: Record<PlatformAccountRow['approval'], string> = { pending: 'Not approved', approved: 'Approved', rejected: 'Rejected' };
const APPROVAL_TONE: Record<PlatformAccountRow['approval'], 'neutral' | 'success' | 'danger'> = { pending: 'neutral', approved: 'success', rejected: 'danger' };

/** A free account that proved its email and waits for Jimi. Paid plans approve themselves and never wait here. */
function isWaiting(a: PlatformAccountRow): boolean {
  return a.approval === 'pending' && a.plan === 'free_code' && a.verified;
}

/** "Waiting for approval": at the top of the page, each with what it put on its page and Approve / Reject. */
function WaitingList({ accounts, saving, onDecide }: { accounts: PlatformAccountRow[]; saving: string | null; onDecide: (row: PlatformAccountRow, approval: 'approved' | 'rejected') => Promise<void> }) {
  if (accounts.length === 0) return null;
  return (
    <section className="adm-panel pl-waiting" aria-labelledby="pl-waiting">
      <h2 className="adm-panel__title" id="pl-waiting">
        Waiting for approval
      </h2>
      <p className="adm-panel__desc">Free sign-ups stay closed, and send no email from Treely, until you approve them.</p>
      <ul className="pl-waiting__list" role="list">
        {accounts.map((a) => (
          <WaitingRow key={a.id} row={a} saving={saving} onDecide={onDecide} />
        ))}
      </ul>
    </section>
  );
}

function WaitingRow({ row, saving, onDecide }: { row: PlatformAccountRow; saving: string | null; onDecide: (row: PlatformAccountRow, approval: 'approved' | 'rejected') => Promise<void> }) {
  const [preview, setPreview] = useState<AccountPreview | null>(null);
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const toggle = async () => {
    setOpen((v) => !v);
    if (preview || open) return;
    try {
      setPreview(await getAccountPreview(row.id));
    } catch (e) {
      setFailed(errorMessage(e));
    }
  };
  return (
    <li className="pl-waiting__item" aria-label={`${row.name}, waiting for approval`}>
      <div className="pl-waiting__who">
        <strong>{row.name}</strong>
        <span>
          {row.url.replace(/^https?:\/\//, '')} · {row.email} · {PLAN_WORDS[row.plan]} · signed up {DATE.format(new Date(row.createdAt))}
        </span>
      </div>
      <div className="pl-waiting__actions">
        <Button size="sm" variant="ghost" onClick={() => void toggle()} aria-expanded={open}>
          {open ? 'Hide preview' : 'Preview'}
        </Button>
        <Button size="sm" variant="primary" onClick={() => void onDecide(row, 'approved')} loading={saving === `${row.id}:approved`} aria-label={`Approve ${row.name}`}>
          Approve
        </Button>
        <Button size="sm" variant="danger-soft" onClick={() => void onDecide(row, 'rejected')} loading={saving === `${row.id}:rejected`} aria-label={`Reject ${row.name}`}>
          Reject
        </Button>
      </div>
      {open ? (
        <div className="pl-preview">
          {failed ? (
            <p>{failed}</p>
          ) : !preview ? (
            <p>Loading</p>
          ) : (
            <>
              <p className="pl-preview__headline">{preview.profile.headline || preview.profile.name}</p>
              {preview.profile.welcome ? <p>{preview.profile.welcome}</p> : null}
              <ul role="list">
                {preview.eventTypes.map((e) => (
                  <li key={e.slug}>
                    <strong>{e.title}</strong>
                    {e.description ? ` ${e.description}` : ''}
                    {e.active ? '' : ' (off)'}
                  </li>
                ))}
              </ul>
              {preview.profile.links.length > 0 ? <p>Links: {preview.profile.links.map((l) => `${l.label} (${l.url})`).join(', ')}</p> : null}
              <p className="pl-preview__note">
                Its page, closed until you approve:{' '}
                <a href={preview.url} target="_blank" rel="noopener noreferrer">
                  {preview.url.replace(/^https?:\/\//, '')}
                </a>
              </p>
            </>
          )}
        </div>
      ) : null}
    </li>
  );
}
