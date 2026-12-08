/**
 * The line at the top of an account's dashboard while its booking page is closed: the email is not
 * confirmed yet, no plan is running, a payment failed, or the account was switched off. It leads to the Plan
 * page, where each of these is put right. Nothing shows while the page is open.
 */
import { useEffect, useState } from 'react';
import { ArrowRight } from 'lucide-react';
import { Link, useLocation } from 'react-router-dom';
import { dollars } from '../../../shared/accounts';
import { TREE_PLAN_LINE } from '../../../shared/trees';
import type { PublicPlan } from '../../../shared/types';
import { getPlan } from '../../lib/api';

function words(plan: PublicPlan): { text: string; action: string } | null {
  if (plan.disabled) return { text: 'This account is switched off, so your booking page is closed.', action: 'See why' };
  if (!plan.verified) return { text: 'Confirm your email to open your booking page. The link is in your inbox.', action: 'Send it again' };
  if (plan.approval === 'rejected') return { text: 'This account is switched off, so your booking page is closed.', action: 'See why' };
  // Only free accounts wait for approval: a paid plan approves itself.
  if (plan.plan === 'free_code' && plan.approval === 'pending') return { text: "Your account is waiting for approval. We'll email you when it's live.", action: 'See your plan' };
  if (plan.plan === 'pending') return { text: `Start your plan: ${dollars(plan.priceCents)} a month. ${TREE_PLAN_LINE}`, action: 'Start my plan' };
  if (plan.plan === 'canceled') return { text: 'Your plan has ended, so your booking page is closed.', action: 'Start it again' };
  if (plan.plan === 'past_due') return { text: plan.open ? 'Your last payment did not go through. Please update your card.' : 'Your booking page is closed until your payment goes through.', action: 'Manage billing' };
  return null;
}

export function PlanBanner() {
  const location = useLocation();
  const [plan, setPlan] = useState<PublicPlan | null>(null);
  const onPlanPage = /\/admin\/plan\/?$/.test(location.pathname);

  // Looked at again on every page, so it goes away as soon as things are put right.
  useEffect(() => {
    const controller = new AbortController();
    getPlan({ signal: controller.signal }).then(setPlan, () => undefined);
    return () => controller.abort();
  }, [location.pathname]);

  if (!plan || onPlanPage) return null;
  const said = words(plan);
  if (!said) return null;
  return (
    <div className="pl-banner" role="status">
      <p>{said.text}</p>
      <Link to="/admin/plan" className="pl-banner__link">
        {said.action} <ArrowRight size={15} aria-hidden="true" />
      </Link>
    </div>
  );
}
