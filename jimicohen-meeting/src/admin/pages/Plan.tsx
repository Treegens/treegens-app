/**
 * /admin/plan on an account's dashboard (treely.si/<name>/admin/plan): the plan, the trees its meetings added,
 * and the way to Stripe to start it or manage billing. Jimi's own account has no plan and never sees this.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRight, CreditCard, MailCheck, Sprout } from 'lucide-react';
import { TREE_PLAN_LINE } from '../../../shared/trees';
import { useNavigate, useLocation } from 'react-router-dom';
import { dollars } from '../../../shared/accounts';
import type { PublicPlan } from '../../../shared/types';
import { errorMessage, getPlan, openBillingPortal, resendVerifyEmail, startPlanCheckout } from '../../lib/api';
import { Badge, Button, LoadingBlock, useToast } from '../../ui';
import { Notice, Page, PageHeader } from '../components/Page';
import { useAdmin } from '../state';

const DATE = new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric' });
const number = (n: number): string => new Intl.NumberFormat('en-US').format(n);

/** The plan in a few words, for the badge. */
function planLabel(plan: PublicPlan): { text: string; tone: 'success' | 'warning' | 'danger' | 'neutral' } {
  if (plan.disabled) return { text: 'Switched off', tone: 'danger' };
  if (plan.approval === 'rejected') return { text: 'Switched off', tone: 'danger' };
  if (plan.plan === 'free_code' && plan.approval === 'pending') return { text: 'Waiting for approval', tone: 'warning' };
  switch (plan.plan) {
    case 'free_code':
      return { text: 'Free', tone: 'success' };
    case 'active':
      return { text: 'Running', tone: 'success' };
    case 'past_due':
      return { text: 'Payment due', tone: 'warning' };
    case 'canceled':
      return { text: 'Ended', tone: 'danger' };
    default:
      return { text: 'Not started', tone: 'neutral' };
  }
}

export function usePlan(): { plan: PublicPlan | null; reload: () => Promise<PublicPlan | null>; error: string | null } {
  const [plan, setPlan] = useState<PublicPlan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      const next = await getPlan();
      setPlan(next);
      setError(null);
      return next;
    } catch (e) {
      setError(errorMessage(e));
      return null;
    }
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { plan, reload, error };
}

export default function PlanPage() {
  const { data } = useAdmin();
  const { plan, reload, error } = usePlan();
  const toast = useToast();
  const location = useLocation();
  const navigate = useNavigate();
  const [busy, setBusy] = useState<'checkout' | 'portal' | 'resend' | null>(null);
  const handledReturn = useRef(false);

  // Back from Stripe Checkout: Stripe tells us it is paid a moment later, so look again a few times.
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const back = params.get('checkout');
    if (!back || handledReturn.current) return;
    handledReturn.current = true;
    navigate({ pathname: location.pathname }, { replace: true });
    if (back !== 'done') return;
    let cancelled = false;
    void (async () => {
      for (let i = 0; i < 10 && !cancelled; i++) {
        const now = await reload();
        if (now?.plan === 'active') {
          toast.success('Thanks, your plan is running', TREE_PLAN_LINE);
          return;
        }
        await new Promise((r) => setTimeout(r, 800));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [location.pathname, location.search, navigate, reload, toast]);

  if (!plan) {
    return (
      <Page width="narrow">
        <PageHeader title="Plan" />
        {error ? <Notice tone="danger">{error}</Notice> : <LoadingBlock label="Loading your plan" minHeight="30vh" />}
      </Page>
    );
  }

  const go = async (what: 'checkout' | 'portal') => {
    setBusy(what);
    try {
      window.location.assign(what === 'checkout' ? await startPlanCheckout() : await openBillingPortal());
    } catch (e) {
      toast.error(errorMessage(e));
      setBusy(null);
    }
  };

  const resend = async () => {
    setBusy('resend');
    try {
      await resendVerifyEmail();
      toast.success('The link is on its way', `Check ${plan.email ?? 'your inbox'}, and the spam folder too.`);
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const label = planLabel(plan);
  const price = dollars(plan.priceCents);
  const needsPlan = plan.plan === 'pending' || plan.plan === 'canceled';
  return (
    <Page width="narrow">
      <PageHeader title="Plan" description="What your booking page costs, and the trees your meetings add up to." meta={<Badge tone={label.tone}>{label.text}</Badge>} />

      {!plan.verified ? (
        <Notice
          tone="warning"
          title="Confirm your email"
          action={
            <Button size="sm" variant="secondary" onClick={resend} loading={busy === 'resend'} iconLeft={<MailCheck size={16} />}>
              Send the link again
            </Button>
          }
        >
          We sent a link to {plan.email}. Your booking page opens once you have opened it.
        </Notice>
      ) : null}

      {plan.verified && plan.plan === 'free_code' && plan.approval === 'pending' ? (
        <Notice tone="info" title="Your account is waiting for approval">
          We'll email you when it's live. Until then you can set up your page here; visitors see that it is waiting for approval.
        </Notice>
      ) : null}

      {plan.disabled || plan.approval === 'rejected' ? (
        <Notice tone="danger" title="This account is switched off">
          Your booking page is closed. Please get in touch if you think this is a mistake.
        </Notice>
      ) : null}

      <section className="adm-panel pl-plan">
        {plan.plan === 'free_code' ? (
          <>
            <h2 className="adm-panel__title">Your page is free</h2>
            <p className="adm-panel__desc">You signed up with a code, so there is nothing to pay.</p>
          </>
        ) : needsPlan ? (
          <>
            <h2 className="adm-panel__title">
              Start your plan: {price} a month
            </h2>
            <p className="adm-panel__desc">
              {plan.plan === 'canceled' ? 'Your plan has ended, so your booking page is closed. Start it again to open it.' : 'Your booking page opens as soon as your plan is running.'} {TREE_PLAN_LINE}
            </p>
            <div className="pl-plan__actions">
              <Button variant="primary" size="lg" onClick={() => go('checkout')} loading={busy === 'checkout'} disabled={!plan.verified || !plan.billingReady} iconRight={<ArrowRight size={18} />}>
                Start my plan
              </Button>
              {!plan.verified ? <p className="adm-panel__desc">Confirm your email first.</p> : !plan.billingReady ? <p className="adm-panel__desc">Payments open soon. Please check back in a little while.</p> : null}
            </div>
          </>
        ) : (
          <>
            <h2 className="adm-panel__title">{plan.plan === 'past_due' ? 'Your last payment did not go through' : 'Your plan is running'}</h2>
            <p className="adm-panel__desc">
              {plan.plan === 'past_due'
                ? `Please update your card${plan.graceEndsAt ? ` by ${DATE.format(new Date(plan.graceEndsAt))}` : ''}. Your booking page stays open until then.`
                : `${price} a month. ${TREE_PLAN_LINE}`}
            </p>
          </>
        )}
        {plan.hasBilling ? (
          <div className="pl-plan__actions">
            <Button variant="secondary" onClick={() => go('portal')} loading={busy === 'portal'} iconLeft={<CreditCard size={16} />}>
              Manage billing
            </Button>
          </div>
        ) : null}
      </section>

      <section className="adm-panel pl-trees" aria-label="Trees">
        <Sprout size={26} aria-hidden="true" />
        <p>
          <strong data-testid="plan-trees">{number(plan.trees)}</strong> {plan.trees === 1 ? 'tree' : 'trees'} through your meetings so far. One for every meeting your guests showed up to, counted a day after it ends.
        </p>
      </section>

      <section className="adm-panel pl-page">
        <h2 className="adm-panel__title">Your booking page</h2>
        <p className="adm-panel__desc">
          {plan.open ? 'It is open: ' : 'It is closed for now: '}
          <a href={data.publicUrl} target="_blank" rel="noopener noreferrer">
            {data.publicUrl.replace(/^https?:\/\//, '')}
          </a>
        </p>
      </section>
    </Page>
  );
}
