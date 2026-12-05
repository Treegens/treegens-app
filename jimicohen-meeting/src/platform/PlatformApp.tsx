/**
 * treely.si's own pages: the front page (what it is, the price, the trees pledged so far), signing up, the
 * link that proves the email, and "find your page". Everything an account does after that happens on its
 * own pages at treely.si/<name> (the same app as Jimi's, mounted there: src/App.tsx).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { ArrowRight, BellRing, CalendarCheck2, CircleCheck, Globe, Leaf, MailCheck, Sprout, TreePine, Users } from 'lucide-react';
import { dollars, normalizeSlug, PLATFORM_NAME, slugProblem } from '../../shared/accounts';
import type { PlatformInfo } from '../../shared/types';
import { ApiFailure, checkSlug, errorMessage, getPlatformInfo, signUp, verifySignup } from '../lib/api';
import { AdminScope } from '../lib/theme';
import { detectZone } from '../lib/tz';
import { Button, ButtonLink, Field, Input, LoadingBlock, cx } from '../ui';
import { PasswordInput } from '../admin/components/AuthLayout';
import { Notice } from '../admin/components/Page';
import '../styles/admin.css';
import '../styles/platform.css';

type Page = 'home' | 'signup' | 'verify' | 'login' | 'missing';

const HOST = typeof window !== 'undefined' ? window.location.host : 'treely.si';

function useTitle(title: string): void {
  useEffect(() => {
    document.title = title;
  }, [title]);
}

function Mark({ size = 34 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
      <rect width="64" height="64" rx="15" fill="#143524" />
      <path d="M32 12 46 34H38l10 14H16l10-14h-8z" fill="#5ede8e" />
      <rect x="29" y="46" width="6" height="8" rx="2" fill="#f2ede2" />
    </svg>
  );
}

function Shell({ children, wide = false }: { children: ReactNode; wide?: boolean }) {
  return (
    <AdminScope colorScheme="light">
      <div className="tp">
        <header className="tp-top">
          <a className="tp-top__brand" href="/">
            <Mark />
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
        <main className={cx('tp-main', wide && 'tp-main--wide')}>{children}</main>
        <footer className="tp-foot">
          <p>Every paid month plants trees with Treegens.</p>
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

const number = (n: number): string => new Intl.NumberFormat('en-US').format(n);

// ───────────── the front page ─────────────

const FEATURES = [
  { icon: CalendarCheck2, title: 'Straight into your calendar', text: 'People pick a time that suits them. It lands in Google Calendar with a Meet link.' },
  { icon: Users, title: 'Meet as a team', text: 'Joint meetings only offer the times when everyone is free.' },
  { icon: BellRing, title: 'Reminders that work', text: 'Emails, texts and even a friendly reminder call, so fewer people forget.' },
  { icon: Globe, title: 'Every time zone', text: 'Your guests see times in their own zone. You never do the sums.' },
];

function Home() {
  useTitle(`${PLATFORM_NAME}: booking pages that plant trees`);
  const { info } = useInfo();
  const price = dollars(info?.priceCents ?? 900);
  const perMonth = info?.treesPerMonth ?? 90;
  return (
    <Shell wide>
      <section className="tp-hero">
        <p className="tp-eyebrow">
          <Sprout size={16} aria-hidden="true" /> Scheduling with roots
        </p>
        <h1 className="tp-hero__title">Booking pages that plant trees</h1>
        <p className="tp-hero__lead">Share one link. People pick a time that works, and it goes straight into your calendar. A simple alternative to Calendly.</p>
        <div className="tp-hero__actions">
          <ButtonLink href="/signup" variant="primary" size="lg" iconRight={<ArrowRight size={18} />}>
            Sign up
          </ButtonLink>
        </div>
      </section>

      <section className="tp-pledge" aria-labelledby="tp-pledge">
        <div className="tp-pledge__price">
          <h2 id="tp-pledge" className="tp-pledge__title">
            {price} a month, which plants {perMonth} trees every month
          </h2>
          <p>Have a code? Enter it when you sign up and your page is free.</p>
        </div>
        <div className="tp-count" role="status" aria-live="polite">
          <TreePine size={28} aria-hidden="true" />
          <div>
            <p className="tp-count__number" data-testid="trees-this-month">
              {info ? number(info.trees.thisMonth) : '…'}
            </p>
            <p className="tp-count__label">trees pledged this month</p>
            {info && info.trees.total > 0 ? <p className="tp-count__sub">{number(info.trees.total)} pledged so far</p> : null}
          </div>
        </div>
      </section>

      <section className="tp-features" aria-label="What you get">
        {FEATURES.map((f) => (
          <article className="tp-feature" key={f.title}>
            <f.icon size={22} aria-hidden="true" />
            <h3>{f.title}</h3>
            <p>{f.text}</p>
          </article>
        ))}
      </section>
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
          <p className="tp-card__text">{done.free ? 'Your code worked: your page is free.' : `After that, start your plan from your dashboard: ${dollars(info?.priceCents ?? 900)} a month, which plants ${info?.treesPerMonth ?? 90} trees every month.`}</p>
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
          Free with a code. Otherwise {dollars(info?.priceCents ?? 900)} a month, which plants {info?.treesPerMonth ?? 90} trees every month.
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
