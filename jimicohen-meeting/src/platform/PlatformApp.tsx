/**
 * treely.si's own pages: the front page (what it is, the trees, the reminder call, the price), signing up, the
 * link that proves the email, and "find your page". Everything an account does after that happens on its
 * own pages at treely.si/<name> (the same app as Jimi's, mounted there: src/App.tsx).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { ArrowRight, BellRing, CalendarCheck2, Check, CircleCheck, Globe, Leaf, MailCheck, PhoneCall, Sprout, Users } from 'lucide-react';
import { dollars, normalizeSlug, PLAN_PRICE_CENTS, PLATFORM_NAME, slugProblem } from '../../shared/accounts';
import { TREE_PLAN_LINE, TREE_PROMISE, TREE_REMINDER_CALL } from '../../shared/trees';
import type { PlatformInfo } from '../../shared/types';
import { ApiFailure, checkSlug, errorMessage, getPlatformInfo, signUp, verifySignup } from '../lib/api';
import { AdminScope } from '../lib/theme';
import { detectZone } from '../lib/tz';
import { Button, ButtonLink, Field, Input, LoadingBlock, cx } from '../ui';
import { PasswordInput } from '../admin/components/AuthLayout';
import { Notice } from '../admin/components/Page';
import { startParallax } from './parallax';
import { TreelyMark } from './TreelyMark';
import '../styles/admin.css';
import '../styles/platform.css';

type Page = 'home' | 'signup' | 'verify' | 'login' | 'missing';

const HOST = typeof window !== 'undefined' ? window.location.host : 'treely.si';

function useTitle(title: string): void {
  useEffect(() => {
    document.title = title;
  }, [title]);
}

function Shell({ children, wide = false, front = false }: { children: ReactNode; wide?: boolean; front?: boolean }) {
  return (
    <AdminScope colorScheme="light">
      <div className={cx('tp', front && 'tp--front')}>
        <header className={cx('tp-top', front && 'tp-top--over')}>
          <a className="tp-top__brand" href="/">
            <TreelyMark />
            <span>{PLATFORM_NAME}</span>
          </a>
          <nav className="tp-top__nav" aria-label="Account">
            <a className="tp-top__link" href="/login">
              Sign in
            </a>
            <a className="tp-top__cta" href="/signup">
              Sign up
            </a>
          </nav>
        </header>
        <main className={cx('tp-main', wide && 'tp-main--wide', front && 'tp-main--front')}>{children}</main>
        <footer className="tp-foot">
          <p>One tree for every meeting people show up to. Planted through Treegens.</p>
        </footer>
      </div>
    </AdminScope>
  );
}

function useInfo(): { info: PlatformInfo | null; failed: boolean } {
  const [info, setInfo] = useState<PlatformInfo | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    getPlatformInfo({ signal: controller.signal }).then(setInfo, (e: unknown) => {
      if (!controller.signal.aborted) setFailed(!(e instanceof DOMException));
    });
    return () => controller.abort();
  }, []);
  return { info, failed };
}

// ───────────── the front page ─────────────

const FEATURES = [
  { icon: CalendarCheck2, title: 'Straight into your calendar', text: 'People pick a time that suits them. It lands in Google Calendar with a Meet link.' },
  { icon: Users, title: 'Meet as a team', text: 'Joint meetings only offer the times when everyone is free.' },
  { icon: BellRing, title: 'Reminders by email and text', text: 'Emails go out a day and an hour before. Texts too, once you connect a phone line (Twilio or Telnyx).' },
  { icon: Globe, title: 'Every time zone', text: 'Your guests see times in their own zone. You never do the sums.' },
];

const STEPS = [
  {
    title: 'Someone books a time',
    text: 'Their confirmation says it plainly: show up, and one tree gets planted in your name. Miss the meeting, and it does not.',
  },
  {
    title: 'The meeting happens',
    text: 'A day after it ends, we count it as attended. If your guest did not come, mark it a no-show in your dashboard and no tree is counted.',
  },
  {
    title: 'We plant the tree',
    text: 'One tree for that meeting, in the name of the guest who booked it. Trees go in the ground in batches through Treegens, and your dashboard keeps the count.',
  },
];

/** The words of the reminder call (server/lib/voice.ts callPhrases), with example names. */
const CALL_LINES: { who: 'assistant' | 'guest'; text: string }[] = [
  { who: 'assistant', text: `Hi Sam, this is Ava, an AI assistant calling for Maya Okafor. A quick reminder about your Intro call today at 3:00 PM your time. ${TREE_REMINDER_CALL} Are you still able to make it?` },
  { who: 'guest', text: 'Yes, I will be there.' },
  { who: 'assistant', text: 'Wonderful, I have you down as confirmed for today at 3:00 PM. Thank you. To reach Maya, call 415 555 0100. Goodbye.' },
];

/**
 * The choice a guest gets on the booking form (src/public/components/DetailsForm.tsx): a phone number, and a
 * switch for the call. Here it starts off, and it can be tried. Nothing is sent anywhere.
 */
function OptInMock() {
  const [on, setOn] = useState(false);
  return (
    <figure className="tp-mock tp-optin" data-testid="call-optin">
      <figcaption className="tp-mock__cap">On your booking form</figcaption>
      <div className="tp-optin__field">
        <span className="tp-optin__label">
          Phone <em>optional</em>
        </span>
        <span className="tp-optin__input" aria-hidden="true">
          <span className="tp-optin__code">US +1</span>
          <span>(415) 555 0132</span>
        </span>
      </div>
      <button type="button" role="switch" aria-checked={on} className={cx('tp-optin__switch', on && 'is-on')} onClick={() => setOn((v) => !v)} data-testid="call-optin-switch">
        <span className="tp-optin__track" aria-hidden="true">
          <span className="tp-optin__thumb" />
        </span>
        <span className="tp-optin__text">
          <strong>Reminder call from Ava, Maya's AI assistant</strong>
          <span>A short call before the meeting. You can confirm, reschedule or cancel by voice.</span>
        </span>
      </button>
      <p className="tp-optin__consent" aria-live="polite">
        {on
          ? "By adding your number you agree to receive reminder texts and an automated reminder call from Maya's AI assistant about this meeting. Message and data rates may apply."
          : 'Off means no call. Try the switch: this is what your guest agrees to.'}
      </p>
    </figure>
  );
}

function CallMock() {
  return (
    <figure className="tp-mock tp-callmock" data-testid="call-script">
      <figcaption className="tp-mock__cap">
        <PhoneCall size={14} aria-hidden="true" /> What the call says
      </figcaption>
      <ol className="tp-callmock__lines" role="list">
        {CALL_LINES.map((line, i) => (
          <li key={i} className={cx('tp-callmock__line', `tp-callmock__line--${line.who}`)}>
            <span className="tp-callmock__who">{line.who === 'assistant' ? 'Ava' : 'Sam'}</span>
            <span>{line.text}</span>
          </li>
        ))}
      </ol>
    </figure>
  );
}

function Home() {
  useTitle(`${PLATFORM_NAME}: booking pages that plant trees`);
  const { info } = useInfo();
  const price = dollars(info?.priceCents ?? PLAN_PRICE_CENTS);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => (root.current ? startParallax(root.current) : undefined), []);
  return (
    <Shell wide front>
      <div ref={root} className="tp-front">
        <section className="tp-hero" data-parallax-section>
          {/* The clock face of the mark, large and far away: it drifts slower than the words. */}
          <div className="tp-hero__sky" data-parallax-scroll="0.35" aria-hidden="true">
            <svg viewBox="0 0 800 800" focusable="false">
              <circle cx="400" cy="400" r="300" fill="none" stroke="#f2ede2" strokeOpacity=".1" strokeWidth="2" />
              <circle cx="400" cy="400" r="210" fill="none" stroke="#f2ede2" strokeOpacity=".07" strokeWidth="2" />
              <g fill="#f2ede2" fillOpacity=".4">
                <circle cx="400" cy="100" r="6" />
                <circle cx="700" cy="400" r="6" />
              </g>
            </svg>
          </div>
          <div className="tp-wrap tp-hero__grid">
            <div className="tp-hero__copy">
              <p className="tp-eyebrow tp-eyebrow--light">
                <Sprout size={16} aria-hidden="true" /> Scheduling with roots
              </p>
              <h1 className="tp-hero__title">
                Booking pages that <em>plant trees</em>
              </h1>
              <p className="tp-hero__lead">Share one link. People pick a time that works, and it goes straight into your calendar. For every meeting they show up to, we plant one tree.</p>
              <div className="tp-hero__actions">
                <a className="tp-btn tp-btn--leaf" href="/signup">
                  Make your booking page <ArrowRight size={18} aria-hidden="true" />
                </a>
                <a className="tp-btn tp-btn--ghost" href="#impact">
                  How the trees work
                </a>
              </div>
              <p className="tp-hero__note">{price} a month. Free with a code. A simple alternative to Calendly.</p>
            </div>
            {/* Nearer than the words: it moves a little faster. */}
            <figure className="tp-hero__card" data-parallax="-36" aria-label="Example: what your guest sees after booking">
              <div className="tp-ticket" aria-hidden="true">
                <p className="tp-ticket__state">
                  <CircleCheck size={16} /> You're booked
                </p>
                <p className="tp-ticket__title">Intro call with Maya</p>
                <p className="tp-ticket__when">Thursday, 3:00 to 3:15 PM</p>
                <p className="tp-ticket__tree">
                  <Sprout size={18} />
                  <span>{TREE_PROMISE}</span>
                </p>
              </div>
            </figure>
          </div>
        </section>

        <section className="tp-pledge" id="impact" aria-labelledby="tp-pledge" data-testid="impact" data-grow>
          <div className="tp-wrap tp-pledge__grid">
            {/* Stays in view while the steps move past it. */}
            <div className="tp-pledge__pin">
              <TreelyMark size={112} grow className="tp-pledge__mark" />
              <p className="tp-eyebrow">The deal</p>
              <h2 id="tp-pledge" className="tp-pledge__title">
                For every meeting your guests show up to, we plant one tree
              </h2>
              <p className="tp-pledge__lead">Not for every booking. For every meeting that really happens. It gives your guests a reason to show up.</p>
            </div>
            <div className="tp-pledge__flow">
              <ol className="tp-steps" role="list">
                {STEPS.map((step, i) => (
                  <li className="tp-step" key={step.title}>
                    <span className="tp-step__n" aria-hidden="true">
                      {i + 1}
                    </span>
                    <h3>{step.title}</h3>
                    <p>{step.text}</p>
                  </li>
                ))}
              </ol>
              <div className="tp-price" data-testid="price">
                <p className="tp-price__amount">
                  {price} <span>a month</span>
                </p>
                <p className="tp-price__text">Have a code? Enter it when you sign up and your page is free. Paid or free, every meeting your guests show up to counts for a tree.</p>
                <a className="tp-btn tp-btn--leaf" href="/signup">
                  Sign up <ArrowRight size={18} aria-hidden="true" />
                </a>
              </div>
            </div>
          </div>
        </section>

        <section className="tp-call" id="reminder-call" aria-labelledby="tp-call" data-testid="reminder-call" data-parallax-section>
          <div className="tp-call__rings" data-parallax="60" aria-hidden="true" />
          <div className="tp-wrap tp-call__grid">
            <div className="tp-call__copy">
              <p className="tp-eyebrow tp-eyebrow--light">
                <PhoneCall size={16} aria-hidden="true" /> AI reminder call
              </p>
              <h2 id="tp-call" className="tp-call__title">
                A call from an AI assistant, about 5 minutes before
              </h2>
              <p className="tp-call__lead">
                If your guest asks for it, an AI assistant rings them just before the meeting starts. It says who it is calling for and when the meeting is. Your guest can say they are coming, ask for a link to pick a new time,
                or cancel, just by talking.
              </p>
              <ul className="tp-call__facts" role="list">
                <li>
                  <Check size={18} aria-hidden="true" />
                  <span>
                    <strong>Only if your guest says yes.</strong> They add a phone number and agree to the call on the booking form. No number or no yes means no call.
                  </span>
                </li>
                <li>
                  <Check size={18} aria-hidden="true" />
                  <span>
                    <strong>About 5 minutes before.</strong> We check for calls that are due every 2 minutes, so the phone rings between 5 and 3 minutes before the start. Never once the meeting has begun.
                  </span>
                </li>
                <li>
                  <Check size={18} aria-hidden="true" />
                  <span>
                    <strong>You connect the phone line.</strong> Calls go out once you connect a phone line (Twilio or Telnyx), and a number guests can call back, in your dashboard. Until then no call is offered or made.
                  </span>
                </li>
                <li>
                  <Check size={18} aria-hidden="true" />
                  <span>
                    <strong>You stay in charge.</strong> New meeting types start with the call 5 minutes before. Move it, switch it off, or set the hours of the day calls may ring.
                  </span>
                </li>
              </ul>
            </div>
            <div className="tp-call__mocks" data-parallax="-28">
              <OptInMock />
              <CallMock />
            </div>
          </div>
        </section>

        <section className="tp-more" aria-labelledby="tp-more">
          <div className="tp-wrap">
            <h2 id="tp-more" className="tp-more__title">
              And the things a booking page should just do
            </h2>
            <div className="tp-features">
              {FEATURES.map((f) => (
                <article className="tp-feature" key={f.title}>
                  <f.icon size={22} aria-hidden="true" />
                  <h3>{f.title}</h3>
                  <p>{f.text}</p>
                </article>
              ))}
            </div>
          </div>
        </section>

        <section className="tp-end" aria-labelledby="tp-end">
          <div className="tp-wrap tp-end__inner">
            <TreelyMark size={56} />
            <h2 id="tp-end" className="tp-end__title">
              Give people a reason to show up
            </h2>
            <p className="tp-end__text">{price} a month, or free with a code. Your page is ready in a few minutes.</p>
            <a className="tp-btn tp-btn--forest" href="/signup">
              Make your booking page <ArrowRight size={18} aria-hidden="true" />
            </a>
          </div>
        </section>
      </div>
    </Shell>
  );
}

// ───────────── signing up ─────────────

type SlugState = { status: 'idle' } | { status: 'checking' } | { status: 'free' } | { status: 'taken'; message: string };

function useSlugCheck(raw: string): SlugState {
  const [state, setState] = useState<SlugState>({ status: 'idle' });
  useEffect(() => {
    const slug = normalizeSlug(raw);
    if (slug === '') return setState({ status: 'idle' });
    const problem = slugProblem(slug);
    if (problem) return setState({ status: 'taken', message: problem });
    setState({ status: 'checking' });
    const controller = new AbortController();
    const timer = setTimeout(() => {
      checkSlug(slug, { signal: controller.signal }).then(
        (r) => setState(r.available ? { status: 'free' } : { status: 'taken', message: r.problem ?? 'That name is taken. Try another one.' }),
        () => {
          if (!controller.signal.aborted) setState({ status: 'idle' });
        },
      );
    }, 300);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [raw]);
  return state;
}

function Signup() {
  useTitle(`Sign up · ${PLATFORM_NAME}`);
  const { info, failed } = useInfo();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [slug, setSlug] = useState('');
  const [code, setCode] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ slug: string; free: boolean; dashboardUrl: string } | null>(null);
  const slugState = useSlugCheck(slug);
  const slugTouched = useRef(false);

  // The address follows the name until the person chooses one themselves.
  const suggested = useMemo(
    () =>
      name
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 30),
    [name],
  );
  useEffect(() => {
    if (!slugTouched.current) setSlug(suggested);
  }, [suggested]);

  if (!info && !failed) {
    return (
      <Shell>
        <LoadingBlock label="Loading" minHeight="40vh" />
      </Shell>
    );
  }
  if (info && (!info.signupsOpen || !info.canEmail)) {
    return (
      <Shell>
        <div className="tp-card">
          <Leaf size={28} aria-hidden="true" className="tp-card__icon" />
          <h1 className="tp-card__title">Sign-ups open soon</h1>
          <p className="tp-card__text">We are getting things ready. Please come back in a little while.</p>
        </div>
      </Shell>
    );
  }

  if (done) {
    return (
      <Shell>
        <div className="tp-card">
          <MailCheck size={30} aria-hidden="true" className="tp-card__icon" />
          <h1 className="tp-card__title">Check your email</h1>
          <p className="tp-card__text">
            We sent a link to <strong>{email.trim()}</strong>. Open it to confirm your address, and your page at {HOST}/{done.slug} opens.
          </p>
          <p className="tp-card__text">{done.free ? 'Your code worked: your page is free.' : `After that, start your plan from your dashboard: ${dollars(info?.priceCents ?? PLAN_PRICE_CENTS)} a month. ${TREE_PLAN_LINE}`}</p>
          <ButtonLink href={`/${done.slug}/admin`} variant="secondary" size="lg" block iconRight={<ArrowRight size={18} />}>
            Open my dashboard
          </ButtonLink>
        </div>
      </Shell>
    );
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setFormError(null);
    const local: Record<string, string> = {};
    if (!name.trim()) local.name = 'Tell us your name.';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) local.email = 'That email address does not look right.';
    if (password.length < 10) local.password = 'Use at least 10 characters.';
    const problem = slugProblem(normalizeSlug(slug));
    if (problem) local.slug = problem;
    else if (slugState.status === 'taken') local.slug = slugState.message;
    setErrors(local);
    if (Object.keys(local).length > 0) return;
    setBusy(true);
    try {
      const res = await signUp({ name: name.trim(), email: email.trim(), password, slug: normalizeSlug(slug), ...(code.trim() ? { code: code.trim() } : {}), timezone: detectZone() });
      setDone({ slug: res.slug, free: res.plan === 'free_code', dashboardUrl: res.dashboardUrl });
    } catch (err) {
      if (err instanceof ApiFailure && err.fields) setErrors(err.fields);
      else setFormError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const slugHint =
    slugState.status === 'free' ? (
      <span className="tp-ok">
        <CircleCheck size={14} aria-hidden="true" /> {HOST}/{normalizeSlug(slug)} is free
      </span>
    ) : slugState.status === 'checking' ? (
      'Checking…'
    ) : (
      'Lower case letters, numbers and hyphens.'
    );

  return (
    <Shell>
      <div className="tp-form">
        <p className="adm-auth__eyebrow">Sign up</p>
        <h1 className="adm-auth__title">Make your booking page</h1>
        <p className="adm-auth__desc">
          Free with a code. Otherwise {dollars(info?.priceCents ?? PLAN_PRICE_CENTS)} a month. {TREE_PLAN_LINE}
        </p>
        <form className="adm-auth__fields" onSubmit={submit} noValidate>
          {formError ? <Notice tone="danger">{formError}</Notice> : null}
          <Field label="Your name" error={errors.name}>
            <Input value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" size="lg" autoFocus />
          </Field>
          <Field label="Email" error={errors.email}>
            <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" size="lg" inputMode="email" />
          </Field>
          <Field label="Password" error={errors.password} hint="At least 10 characters.">
            <PasswordInput value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" size="lg" />
          </Field>
          <Field label="Your page's address" error={errors.slug ?? (slugState.status === 'taken' ? slugState.message : undefined)} hint={slugHint}>
            <Input
              value={slug}
              onChange={(e) => {
                slugTouched.current = true;
                setSlug(e.target.value);
              }}
              leading={<span className="tp-prefix">{HOST}/</span>}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              size="lg"
              maxLength={30}
            />
          </Field>
          {info?.codeEnabled !== false ? (
            <Field label="Code (if you have one)" error={errors.code}>
              <Input value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" autoCapitalize="characters" spellCheck={false} size="lg" />
            </Field>
          ) : null}
          <Button type="submit" variant="primary" size="lg" block loading={busy} loadingLabel="Making your page" iconRight={<ArrowRight size={18} />}>
            Create my page
          </Button>
          <p className="tp-small">
            Already have a page? <a href="/login">Sign in</a>
          </p>
        </form>
      </div>
    </Shell>
  );
}

// ───────────── the link that proves the email ─────────────

function Verify() {
  useTitle(`Confirm your email · ${PLATFORM_NAME}`);
  const [state, setState] = useState<{ status: 'working' } | { status: 'done'; slug: string } | { status: 'ended'; message: string }>({ status: 'working' });
  const ran = useRef(false);
  useEffect(() => {
    if (ran.current) return;
    ran.current = true;
    const params = new URLSearchParams(window.location.search);
    const slug = params.get('a') ?? '';
    const token = params.get('t') ?? '';
    // The token leaves the address bar (and the history) at once.
    window.history.replaceState(null, '', '/signup/verify');
    verifySignup(slug, token).then(
      (r) => setState({ status: 'done', slug: r.slug }),
      (e: unknown) => setState({ status: 'ended', message: e instanceof ApiFailure ? e.message : errorMessage(e) }),
    );
  }, []);
  return (
    <Shell>
      <div className="tp-card">
        {state.status === 'working' ? (
          <LoadingBlock label="Confirming your email" minHeight="160px" />
        ) : state.status === 'done' ? (
          <>
            <CircleCheck size={30} aria-hidden="true" className="tp-card__icon" />
            <h1 className="tp-card__title">Your email is confirmed</h1>
            <p className="tp-card__text">Thanks. Your dashboard is ready for you.</p>
            <ButtonLink href={`/${state.slug}/admin`} variant="primary" size="lg" block iconRight={<ArrowRight size={18} />}>
              Open my dashboard
            </ButtonLink>
          </>
        ) : (
          <>
            <h1 className="tp-card__title">This link has ended</h1>
            <p className="tp-card__text">{state.message}</p>
            <ButtonLink href="/login" variant="secondary" size="lg" block>
              Sign in
            </ButtonLink>
          </>
        )}
      </div>
    </Shell>
  );
}

// ───────────── find your page ─────────────

function Login() {
  useTitle(`Sign in · ${PLATFORM_NAME}`);
  const [slug, setSlug] = useState('');
  const [error, setError] = useState<string | null>(null);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const name = normalizeSlug(slug.replace(/^https?:\/\//, '').replace(new RegExp(`^${HOST.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`), '').split('/')[0]);
    const problem = slugProblem(name);
    if (problem) return setError('Enter the name in your page’s address, for example ada for ' + HOST + '/ada.');
    window.location.assign(`/${name}/admin`);
  };
  return (
    <Shell>
      <div className="tp-form">
        <p className="adm-auth__eyebrow">Welcome back</p>
        <h1 className="adm-auth__title">Sign in</h1>
        <p className="adm-auth__desc">Your dashboard is at your page’s address with /admin at the end.</p>
        <form className="adm-auth__fields" onSubmit={submit} noValidate>
          <Field label="Your page's address" error={error}>
            <Input value={slug} onChange={(e) => setSlug(e.target.value)} leading={<span className="tp-prefix">{HOST}/</span>} autoCapitalize="none" spellCheck={false} size="lg" autoFocus />
          </Field>
          <Button type="submit" variant="primary" size="lg" block iconRight={<ArrowRight size={18} />}>
            Go to my dashboard
          </Button>
        </form>
      </div>
    </Shell>
  );
}

function Missing() {
  useTitle(`Not found · ${PLATFORM_NAME}`);
  return (
    <Shell>
      <div className="tp-card">
        <h1 className="tp-card__title">There is no page here</h1>
        <p className="tp-card__text">Check the address, or make a booking page of your own.</p>
        <ButtonLink href="/" variant="secondary" size="lg" block>
          Go to the front page
        </ButtonLink>
      </div>
    </Shell>
  );
}

export default function PlatformApp({ page }: { page: Page }) {
  switch (page) {
    case 'home':
      return <Home />;
    case 'signup':
      return <Signup />;
    case 'verify':
      return <Verify />;
    case 'login':
      return <Login />;
    default:
      return <Missing />;
  }
}
