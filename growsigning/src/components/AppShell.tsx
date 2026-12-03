'use client';
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { api, toast, oops } from './ui';
import { Logo } from './Brand';
import { fmtNum, totalWorthShowing } from '@/lib/impact';
import { HandedOver, type Locked } from './HandedOver';
import { EmailProblemBanner } from './EmailProblem';
import { TwoStepRequired, TwoStepResetBanner } from './TwoStep';
import { HelpChatButton } from './HelpChat';
import { ConfirmBanner } from './ConfirmEmail';
import { SideNav, TabBar } from './AppNav';
import { navOn, pageTitle } from '@/lib/nav';
// The account's sign-in rules (src/server/secpolicy.ts): a longer password first, and the warning before an idle sign-out.
import { PasswordRequired } from './PasswordRequired';
// "One more thing": the phone number of a login (src/server/signuprules.ts).
import { PhoneRequired } from './PhoneRequired';
import { IdleWarning } from './IdleWarning';
import { signedOutPath, QUIET_HEADER } from '@/lib/signinrules';
// The sender's screens in the sender's language (lang-sender): chosen under Settings, Profile, else the browser's.
import { useSenderLang, SenderLangProvider, senderRich } from './senderLang';
import { senderT } from '@/lib/senderlang';
import { useDocumentLang } from './sign/lang';
import { lockIfHanded } from './sign/offlineInPerson';

type Me = { user: any; account: any; role: string; accounts: any[]; billing: any; /** What the account switched on or off for itself (src/server/tenantpolicy.ts). */ policy?: { impact_display: 'on' | 'off'; ai_helper: 'on' | 'off'; white_label: boolean };outbox: boolean; /** The operator of this server has switched text messages on. */ text_messages?: boolean; /** WhatsApp and calls with a code are set up (src/lib/channels.ts). */ whatsapp?: boolean; phone_calls?: boolean; whatsapp_daily?: number; /** This server turns Word files and the like into PDF on upload (src/server/convert.ts). */ converts?: boolean; /** An admin switched on "People may sign on paper" (src/server/paper.ts). */ paper_signing?: boolean; admins: number; members: number; operator: boolean; /** Listed as an operator, with two-step login still off: the operator pages say to switch it on. */ operator_needs_two_step?: boolean; /** Key dates is on for this account (src/server/airepo.ts). */ key_dates?: boolean; /** Delegates are allowed in this account (src/server/delegation.ts). */ delegation?: boolean; /** A member whose admins turned stamps off (src/server/switches.ts). */ no_stamps?: boolean; /** An admin of an organisation above accounts (src/server/orgs.ts). */ org_admin?: boolean; /** The role by name and what it can do (src/lib/perm.ts). */ my_role?: import('@/lib/perm').MyRole; support_email: string | null; /** This server runs under a government agreement: the line Settings, Plan shows (src/lib/billingmode.ts). */ agreement?: string; reload: (quiet?: boolean) => void };
const MeCtx = createContext<Me | null>(null);
export const useMe = () => useContext(MeCtx)!;
// For the sender screen inside a customer's app (app/embed/send), which has no menus and no AppShell around it.
export const MeProvider = MeCtx.Provider;

export function AppShell({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<any>(null);
  const [impact, setImpact] = useState<any>(null);
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState('');
  const path = usePathname();
  const router = useRouter();
  const lang = useSenderLang(me);
  const T = (key: string, vars?: Record<string, string | number>) => senderT(lang, key, vars);
  // The whole document, dialogs and toasts too, carries the language and its direction (English: nothing changes).
  useDocumentLang(lang);

  // Set while this browser is locked because the device was handed to someone to sign in person. Then no page of
  // the account is drawn, only the screen that asks for the owner's password (HandedOver).
  const [locked, setLocked] = useState<Locked | null>(null);

  // quiet: a look of the page's own (waiting for the email to be confirmed) that is not use of the app, so the sign-in
  // rule "Sign out after" still counts the browser as idle (QUIET_HEADER, src/server/secpolicy.ts).
  const reload = useCallback((quiet?: boolean) => {
    // A device handed over to sign in person without signal locks the account first (offlineInPerson.ts).
    lockIfHanded().then(() => api('/me', quiet === true ? { headers: { [QUIET_HEADER]: '1' } } : {})).then((m) => {
      if (m.handed_over) return setLocked(m.handed_over);
      setLocked(null);
      // A browser that a sign-in rule signed out is told why on the sign-in page (signed_out comes once).
      if (!m.user) router.replace(signedOutPath(m.signed_out, window.location.pathname));
      else setMe(m);
    }).catch(oops);
  }, [router]);
  useEffect(reload, [reload]);
  useEffect(() => {
    // "Host signing now" says so before it leaves this page, and the account is put away at once: the Back button
    // then brings back the lock, not the envelope. The server locks the session when the signing page opens.
    const handed = (e: Event) => setLocked((l) => l || { name: me?.user?.name || 'the owner of this account', has_password: me?.user?.has_password !== false, signer: (e as CustomEvent).detail?.signer || null, envelope_id: (e as CustomEvent).detail?.envelope_id || null });
    // A page of the account that was open in another tab, or comes back from the browser's history, asks whether
    // it may still show what it shows as soon as it is looked at again.
    // One that was signed out meanwhile (a sign-in rule, or signing out in another tab) goes to the sign-in page.
    const look = () => document.visibilityState === 'visible' && api('/me').then((m) => (m.handed_over ? setLocked(m.handed_over) : m.user ? setLocked(null) : me && window.location.assign(signedOutPath(m.signed_out, window.location.pathname)))).catch(() => {});
    window.addEventListener('sg-handed-over', handed);
    window.addEventListener('pageshow', look);
    document.addEventListener('visibilitychange', look);
    return () => {
      window.removeEventListener('sg-handed-over', handed);
      window.removeEventListener('pageshow', look);
      document.removeEventListener('visibilitychange', look);
    };
  }, [me]);
  useEffect(() => {
    if (me) api('/impact').then(setImpact).catch(() => {});
  }, [me, path]);
  useEffect(() => setOpen(false), [path]);
  // A send that the server refused because this login has no phone number yet (ui.tsx sends the event): the screen
  // that asks for it comes up over the page, which stays as it is underneath.
  const [phoneOver, setPhoneOver] = useState(false);
  useEffect(() => {
    const ask = () => setPhoneOver(true);
    window.addEventListener('sg:phone', ask);
    return () => window.removeEventListener('sg:phone', ask);
  }, []);
  // Each page of the app has its own name in the browser tab (src/lib/nav.ts).
  useEffect(() => {
    if (!me) return;
    const want = pageTitle(path, (n) => (n.key ? senderT(lang, n.key) : n.label));
    const set = () => {
      if (document.title !== want) document.title = want;
    };
    set();
    // The site's own title comes back when a page is swapped in (a redirect into the editor, say): put ours back.
    const seen = new MutationObserver(set);
    seen.observe(document.head, { childList: true, subtree: true, characterData: true });
    return () => seen.disconnect();
  }, [path, me, lang]);
  // The phone's menu closes with Escape, and the keyboard goes back to the button that opened it.
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      document.getElementById('tab-menu')?.focus();
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [open]);
  useEffect(() => {
    // Set by the login form when signing in cancelled a pending account closure.
    try {
      if (sessionStorage.getItem('sg_restored')) {
        sessionStorage.removeItem('sg_restored');
        toast(senderT(lang, 'shell.welcome_back'));
      }
      // Anything else the sign-in did: joined a team from an invitation, could not join it, or was given a workspace.
      // It is a few sentences, so it stays on screen until it is dismissed.
      const said = sessionStorage.getItem('sg_notice');
      if (said) {
        sessionStorage.removeItem('sg_notice');
        setNotice(said);
      }
    } catch {
      /* storage can be unavailable */
    }
  }, []);

  if (locked) return <HandedOver info={locked} onUnlocked={reload} />;
  if (!me) return <div className="muted center" style={{ padding: 80 }}>{T('shell.loading')}</div>;
  const inLang = (node: ReactNode) => <SenderLangProvider value={lang}>{node}</SenderLangProvider>;
  // This account asks everyone for two-step login and this person has none: nothing of it is drawn until they have
  // set it up (the server refuses the rest with "two_step_setup", src/server/twostep.ts).
  if (me.two_step?.setup_required) return inLang(<MeCtx.Provider value={{ ...me, reload }}><TwoStepRequired me={me} /></MeCtx.Provider>);
  // The same for a member whose password is shorter than the account asks (the server refuses the rest).
  if (me.rules?.password_needed) return inLang(<MeCtx.Provider value={{ ...me, reload }}><PasswordRequired me={me} /></MeCtx.Provider>);
  // A login without a phone number: one made with Google or Microsoft gives it before the app opens, one from
  // before the rule is asked once and may say not now (PhoneRequired.tsx).
  if (me.phone?.ask === 'now' || me.phone?.ask === 'may_wait') return inLang(<MeCtx.Provider value={{ ...me, reload }}><PhoneRequired me={me} onDone={reload} /></MeCtx.Provider>);
  // Only in an account with "Sign out after N minutes of no use": the line that warns two minutes before.
  const idleLine = me.rules?.idle_minutes ? <IdleWarning minutes={me.rules.idle_minutes} account={me.account.name} /> : null;
  const idle = <>{idleLine}{phoneOver && me.phone?.needed && <div className="phone-over" role="dialog" aria-modal="true" aria-label={T('phone.title')}><PhoneRequired me={me} onDone={() => (setPhoneOver(false), reload())} onClose={() => setPhoneOver(false)} /></div>}</>;
  const full = /^\/app\/(envelopes|templates)\/[^/]+\/edit/.test(path);
  if (full) return inLang(<MeCtx.Provider value={{ ...me, reload }}>{idle}{me.two_step?.reset_at && <div className="full-ts-reset"><TwoStepResetBanner me={{ ...me, reload }} /></div>}{children}</MeCtx.Provider>);

  return inLang(
    <MeCtx.Provider value={{ ...me, reload }}>
      {idle}
      {/* The first stop for a keyboard: past the menu, straight to the page. Its words are drawn by start.css when
          it has the focus, so a screen without a keyboard in use has nothing more on it. */}
      <a href="#app-main" className="app-skip" aria-label={T('shell.skip')} />
      <div className="mobilebar">
        <Link href="/app" className="row mobilebar-logo"><Logo height={20} tone="dark" /></Link>
        {/* With more than one workspace, a phone shows which one this is without opening the menu. */}
        {me.accounts?.length > 1 && <span className="truncate" style={{ flex: 1, minWidth: 0, margin: '0 10px', textAlign: 'right', fontSize: 12.5, opacity: 0.85 }} title={T('shell.workspace')}>{me.account.name}</span>}
      </div>
      <div className="shell">
        <aside id="app-menu" className={`side${open ? ' open' : ''}`} aria-label={T('shell.menu')}>
          <Link href="/app" className="brand"><Logo height={24} tone="dark" /></Link>
          {/* Nine entries: the one start button, five pages, More, Settings and Help (src/lib/nav.ts). */}
          <SideNav path={path} role={me.role} userId={me.user.id} on={{ keyDates: !!me.key_dates, counter: !!me.counter }} can={me.my_role?.custom ? me.my_role.can : null} onGo={() => setOpen(false)} />
          {/* Help, once: it opens the helper, and the help page is the link inside it (components/HelpChat.tsx). */}
          <HelpChatButton className="nav hc-open hc-nav">{T('shell.help')}</HelpChatButton>
          {(me.operator || me.operator_needs_two_step) && <Link href="/app/operator" className={`nav${navOn('/app/operator', path) ? ' on' : ''}`}>{T('nav.operator')}</Link>}
          {me.outbox && <a className="nav" href="/dev/outbox" target="_blank">{T('shell.dev_outbox')}</a>}
          {/* The account's total of paper saved, only once it is large enough to mean something (src/lib/impact.ts).
              Until then, and while it loads, nothing stands here. The saving of one document is said where it is sent. */}
          {impact && totalWorthShowing(impact.account.sheets)
            ? <div className="impact">{senderRich(lang, 'shell.impact', { sheets: <b className="num">{fmtNum(impact.account.sheets)}</b> }, { account: me.account.name })}</div>
            : <div className="side-gap" />}
          <div className="me">
            <div className="truncate" style={{ color: '#fff', fontWeight: 600 }}>{me.user.name}</div>
            <div className="truncate">{me.account.name}</div>
            {/* The address of the people who run this server is not repeated here: Help is the one way to a person (charter 2.1, P12),
                and its "Talk to a person" reaches them (repair-simplicity-r6). */}
            {/* The usage line (research/ux-charter.md 2.1). Absent while payments are not connected: nothing is counted then. */}
            {typeof me.billing?.signatures?.available === 'number' && (
              <Link href="/app/settings?tab=billing" className="usage-line" onClick={() => setOpen(false)}>{T('shell.left', { count: Math.max(0, me.billing.signatures.available) })}</Link>
            )}
            {me.accounts.length > 1 && (
              <select style={{ marginTop: 6, padding: '4px 6px', fontSize: 12.5 }} value={me.account.id} aria-label={T('shell.switch')}
                onChange={(e) => api('/auth/switch', { body: { account_id: e.target.value } }).then(() => window.location.assign('/app')).catch(oops)}>
                {me.accounts.map((a: any) => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select>
            )}
            <button className="btn sm ghost side-out" style={{ color: '#cfe2d3', padding: '4px 0', marginTop: 4 }} onClick={() => api('/auth/logout', { method: 'POST' }).then(() => window.location.assign('/'))}>{T('shell.sign_out')}</button>
          </div>
        </aside>
        <main className="main" id="app-main" tabIndex={-1}>
          {me.account.paused && (
            <div className="banner paused" role="alert">
              <span><b>{T('shell.paused.title')}</b> {T('shell.paused.body', { reason: String(me.account.paused).replace(/[.\s]+$/, '') })}</span>
              <Link href="/help" className="btn sm">{T('shell.paused.contact')}</Link>
            </div>
          )}
          {/* An organisation above this workspace switched its sending off (src/server/orgs.ts): said on every page,
              so nobody prepares a whole document to learn it at Send. Absent for every other workspace. */}
          {me.org?.sending_off && !me.account.paused && (
            <div className="banner paused" role="status" data-feature="gov-G13">
              <span>{me.org.sending_off}</span>
            </div>
          )}
          {/* Our last email to this login came back for good: said on every page until it is dealt with. */}
          <EmailProblemBanner me={{ ...me, reload }} />
          {/* A reset by email of two-step login is under way: said on every page until it stops or takes effect. */}
          <TwoStepResetBanner me={{ ...me, reload }} />
          {notice && (
            <div className={`notice${/did not join/.test(notice) ? ' warn' : ''} row between wrap`} style={{ marginBottom: 16 }} role="status">
              <span>{notice}</span>
              <button className="btn sm" onClick={() => setNotice('')}>{T('shell.ok')}</button>
            </div>
          )}
          {/* Not confirmed yet: the 6-digit code from the email is typed right here, and the banner goes by itself
              once the address is confirmed in this tab or anywhere else (ConfirmEmail.tsx). */}
          <ConfirmBanner me={{ ...me, reload }} />

          {children}
        </main>
      </div>
      <TabBar path={path} menuOpen={open} onMenu={() => setOpen(!open)} can={me.my_role?.custom ? me.my_role.can : null} />
    </MeCtx.Provider>
  );
}
