/**
 * Integrations: Google Calendar, email sending, a phone line (Twilio or Telnyx, for texts and reminder calls) and the
 * Anthropic key for the voice assistant. Written for someone who is not a developer: every
 * card has a status, numbered steps in plain words, copy buttons for anything that must be
 * pasted elsewhere, and a test whose answer shows up right next to the button.
 *
 * Keys are write-only. Inputs are never pre-filled, the server only tells us "saved" (and a
 * masked hint), and only what is typed here is ever sent.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Bot, CalendarCheck, Check, ChevronRight, CircleCheck, Mail, MessageSquareText, PhoneCall, RefreshCw, Send, Unplug } from 'lucide-react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import type { AdminHost, GoogleCalendarListItem, GoogleRemovalPreview, IntegrationsStatus, IntegrationsUpdate, SiteSettings } from '../../../shared/types';
import { APP_BASE, ApiFailure, disconnectGoogle, errorMessage, getAccountCalendars, getHostCalendars, getRemovalPreview, googleConnectUrl, removeGoogleAccount, saveIntegrations, saveSite, testIntegration, updateHost } from '../../lib/api';
import { IS_ACCOUNT } from '../../lib/mount';
import { PLATFORM_NAME } from '../../../shared/accounts';
import { accountsNeedingReconnect, allAccounts, extraAccounts } from '../../lib/googleAccounts';
import { OtherGoogleAccounts, accountsSummary, removalLines, type AccountsApi } from '../components/GoogleAccounts';
import { Button, Checkbox, ConfirmDialog, Field, Input, RadioGroup, SegmentedControl, Select, Skeleton, Switch, useToast } from '../../ui';
import { Notice, Page, PageHeader } from '../components/Page';
import { IntegrationCard, IxBlock, useIntegrationTest } from '../components/x/IntegrationCard';
import type { IntegrationStatus } from '../components/x/IntegrationCard';
import { CopyField, Ext, SecretField, Step, Steps, TestResult } from '../components/x/bits';
import { firstName } from '../format';
import { announceGoogleReturn, findScreenAccount } from '../googleReturn';
import { formatDateLong } from '../../lib/tz';
import { endedOnItsDay, testingEndedAdvice } from '../../../shared/calendar';
import { callbackProblem } from '../../../shared/defaults';
import { phoneLine } from '../../../shared/phone';
import type { PhoneProvider } from '../../../shared/types';
import { useAdmin } from '../state';
import '../../styles/adminx.css';

type CardId = 'google' | 'email' | 'twilio' | 'assistant';
const CARD_IDS: CardId[] = ['google', 'email', 'twilio', 'assistant'];

// Quickest first: on a phone line every second of silence after the caller speaks is heard.
const MODELS: { id: string; label: string }[] = [
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5 (recommended: quickest replies, lowest cost)' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 (more natural wording, a little slower and pricier)' },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5 (slowest on a phone line)' },
];

const E164 = /^\+[1-9]\d{6,14}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function cleanPhone(input: string): string {
  return input.replace(/[\s().-]/g, '');
}

/** A call needs a Twilio number of its own: a Messaging Service only sends texts. */
function canCall(t: IntegrationsStatus['twilio']): boolean {
  return t.calls ?? (t.configured && !!t.fromNumber);
}

/** Why Gmail cannot send right now, whichever sender is chosen. Null when it can, or was never allowed. */
function gmailTrouble(owner: AdminHost, keysSaved: boolean): 'needs_reconnect' | 'keys_missing' | null {
  if (!owner.google?.gmailSend) return null;
  if (!keysSaved) return 'keys_missing';
  return owner.google.status === 'needs_reconnect' ? 'needs_reconnect' : null;
}

function googleReason(reason: string | null): string {
  const r = (reason ?? '').trim();
  if (!r) return 'Google did not finish connecting. Please try again.';
  if (r === 'access_denied') return 'The Google screen was closed before access was allowed. Press Connect to try again.';
  if (r === 'no_refresh_token') return 'Google did not return a long-lived token. Remove this app at myaccount.google.com/permissions, then connect again.';
  return r.slice(0, 240);
}

/**
 * Splits a refused save into messages for the fields on screen (keyed like the API's `fields`,
 * for example "twilio.authToken") and, when nothing points at a field, one line for the notice.
 */
function refusal(e: unknown, known: string[], fallback: string): { fields: Record<string, string>; notice: string | null } {
  const all = e instanceof ApiFailure && e.fields ? e.fields : {};
  const fields = Object.fromEntries(Object.entries(all).filter(([key]) => known.includes(key)));
  const other = Object.entries(all).find(([key]) => !known.includes(key));
  if (Object.keys(fields).length) return { fields, notice: other ? other[1] : null };
  return { fields: {}, notice: other ? other[1] : errorMessage(e, fallback) };
}

/** Drops the message of a field the owner is correcting. */
function without(fields: Record<string, string>, key: string): Record<string, string> {
  if (!(key in fields)) return fields;
  const { [key]: _gone, ...rest } = fields;
  void _gone;
  return rest;
}

/** Said under a value that is set in the deployment's environment and therefore cannot be changed here. */
function EnvNote({ names }: { names: string }) {
  // On an account's dashboard (treely.si/<name>) these are the platform's, lent to every account.
  if (IS_ACCOUNT) return <p className="ix-text">{PLATFORM_NAME} provides this for you. There is nothing to set up here.</p>;
  return <p className="ix-text">Set in your deployment settings ({names}), which win over anything saved here. Change it there and redeploy.</p>;
}

/** Shared helpers for the four cards. */
function useApply() {
  const { data, setData } = useAdmin();
  const latest = useRef(data);
  latest.current = data;
  return useMemo(
    () => ({
      integrations: (integrations: IntegrationsStatus) => setData({ ...latest.current, integrations }),
      site: (site: SiteSettings) => setData({ ...latest.current, site }),
      host: (host: AdminHost) => setData({ ...latest.current, hosts: latest.current.hosts.map((h) => (h.id === host.id ? host : h)) }),
    }),
    [setData],
  );
}

interface CardProps {
  open: boolean;
  onToggle: () => void;
}

// ═════════════════════════════ Google Calendar ═════════════════════════════

/**
 * Google said, when this connection was made, that it ends on a set day. Usually the consent screen is
 * still in "Testing", where a connection lasts 7 days; it is also so when a time limit was picked on
 * Google's screen. Google does not say which, so both are named. Connecting again without either removes the end.
 */
function ExpiryNotice({ endsAt, zone, onReconnect }: { endsAt: string; zone: string; onReconnect: () => void }) {
  const ms = Date.parse(endsAt);
  if (!Number.isFinite(ms)) return null;
  let day: string;
  try {
    day = formatDateLong(ms, zone);
  } catch {
    day = formatDateLong(ms, 'UTC');
  }
  const ended = ms <= Date.now();
  return (
    <Notice
      tone="warning"
      title={ended ? `This connection stopped working on ${day}` : `This connection ends on ${day}`}
      action={
        <Button size="sm" variant="secondary" onClick={onReconnect}>
          Reconnect
        </Button>
      }
    >
      {ended ? 'Until you reconnect, no times are offered.' : 'After that, no times are offered until you reconnect.'} An end date like this usually means your consent screen in Google
      Cloud is still in "Testing", where Google ends a connection after 7 days: publish it so it reads "In production" (step 3 of the setup steps), then reconnect. If
      you chose a time limit on Google's screen when you connected, reconnecting and allowing ongoing access is enough.
    </Notice>
  );
}

function GoogleCard({ open, onToggle }: CardProps) {
  const { data, refresh, ownerHost } = useAdmin();
  const apply = useApply();
  const toast = useToast();
  const g = data.integrations.google;
  const hostGoogle = ownerHost.google;
  // A connection is made with the keys below and only works while they are there.
  const keysGone = !!hostGoogle && !g.configured;
  const needsReconnect = hostGoogle?.status === 'needs_reconnect';
  const connected = g.ownerConnected && !!hostGoogle && !needsReconnect && !keysGone;
  const teamConnected = data.hosts.some((h) => allAccounts(h).length > 0);
  // Every account counts for the badge: one that cannot be read closes the owner's times.
  const brokenAccounts = accountsNeedingReconnect(ownerHost);
  const extras = extraAccounts(ownerHost);
  const ownerAccounts = allAccounts(ownerHost);

  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const env = data.integrations.environment?.google;
  const keysFixed = !!env?.clientId && !!env?.clientSecret;
  const [showSteps, setShowSteps] = useState(false);
  const [calendars, setCalendars] = useState<GoogleCalendarListItem[] | null>(null);
  const [calError, setCalError] = useState<string | null>(null);
  const [calBusy, setCalBusy] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [confirmRemoveKeys, setConfirmRemoveKeys] = useState(false);
  const [test, runTest] = useIntegrationTest();

  // An end date Google named when the connection was made (an app still in Testing): the badge says so, not "Connected".
  const endsMs = Date.parse(hostGoogle?.refreshExpiresAt ?? '');
  const endsSoon = connected && Number.isFinite(endsMs) && endsMs > Date.now();
  const status: IntegrationStatus = connected && brokenAccounts.length === 0 && endsSoon
    ? { tone: 'warning', label: `Ends ${new Date(endsMs).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: ownerHost.timezone || 'UTC' })}` }
    : connected && brokenAccounts.length === 0
    ? { tone: 'success', label: 'Connected' }
    : connected
      ? { tone: 'warning', label: brokenAccounts.length === 1 ? '1 account needs reconnecting' : `${brokenAccounts.length} accounts need reconnecting` }
      : keysGone || (ownerAccounts.length > 0 && !g.configured)
      ? { tone: 'danger', label: 'Keys missing' }
      : needsReconnect
        ? { tone: 'warning', label: 'Needs reconnecting' }
        : g.configured
          ? { tone: 'warning', label: 'Keys saved, not connected' }
          : { tone: 'neutral', label: 'Not set up' };

  const hostId = ownerHost.id;
  useEffect(() => {
    if (!open || !connected) return;
    const controller = new AbortController();
    setCalError(null);
    getHostCalendars(hostId, { signal: controller.signal }).then(
      (list) => setCalendars(list),
      (e: unknown) => {
        if (!controller.signal.aborted) setCalError(errorMessage(e, 'Your calendars could not be loaded.'));
      },
    );
    return () => controller.abort();
  }, [open, connected, hostId]);

  const idLooksOff = clientId.trim() !== '' && !/\.apps\.googleusercontent\.com$/.test(clientId.trim());
  const canSaveKeys = g.configured ? clientId.trim() !== '' || clientSecret.trim() !== '' : clientId.trim() !== '' && clientSecret.trim() !== '';

  const saveKeys = async () => {
    if (!canSaveKeys || saving) return;
    setSaving(true);
    setError(null);
    setFields({});
    try {
      const update: IntegrationsUpdate = { google: {} };
      if (clientId.trim()) update.google!.clientId = clientId.trim();
      if (clientSecret.trim()) update.google!.clientSecret = clientSecret.trim();
      apply.integrations(await saveIntegrations(update));
      setClientId('');
      setClientSecret('');
      toast.success('Google keys saved', keysGone ? 'Your calendar connection can be used again.' : 'One step left: connect your calendar.');
    } catch (e) {
      const refused = refusal(e, ['google.clientId', 'google.clientSecret'], 'The keys could not be saved. Please try again.');
      setFields(refused.fields);
      setError(refused.notice);
    } finally {
      setSaving(false);
    }
  };

  const removeKeys = async () => {
    try {
      apply.integrations(await saveIntegrations({ google: { clientId: '', clientSecret: '' } }));
      if (teamConnected) toast.warning('Google keys removed', 'Connected calendars stop working until you add the same keys again.');
      else toast.success('Google keys removed');
    } catch (e) {
      toast.error('The keys were not removed', errorMessage(e));
      throw e;
    }
  };

  const connect = (gmail = false) => {
    window.location.assign(googleConnectUrl({ hostId: ownerHost.id, returnTo: `${APP_BASE}/admin/integrations`, gmail: gmail || !!hostGoogle?.gmailSend }));
  };

  // The rows of the other accounts talk to the dashboard's own routes.
  const accountsApi: AccountsApi = {
    listCalendars: (accountId, signal) => getAccountCalendars(ownerHost.id, accountId, { signal }),
    saveCalendars: (accountId, busyCalendarIds) => updateHost(ownerHost.id, { googleCalendars: { accountId, busyCalendarIds } }),
    preview: (accountId) => getRemovalPreview(ownerHost.id, accountId),
    remove: (accountId) => removeGoogleAccount(ownerHost.id, accountId),
    connectUrl: ({ add, accountId }) => googleConnectUrl({ hostId: ownerHost.id, returnTo: `${APP_BASE}/admin/integrations`, add, accountId, gmail: !add && !accountId ? !!hostGoogle?.gmailSend : false }),
    test: (accountId) => testIntegration({ channel: 'google', accountId }),
  };

  // What removing or replacing the main account changes, read when its dialog opens.
  const [mainPreview, setMainPreview] = useState<GoogleRemovalPreview | null>(null);
  const [confirmSwitch, setConfirmSwitch] = useState(false);
  const mainId = hostGoogle?.id ?? '';
  useEffect(() => {
    if (!(confirmDisconnect || confirmSwitch) || !mainId) return;
    let live = true;
    setMainPreview(null);
    getRemovalPreview(ownerHost.id, mainId).then(
      (p) => live && setMainPreview(p),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [confirmDisconnect, confirmSwitch, mainId, ownerHost.id]);
  const switchAccount = () => {
    window.location.assign(googleConnectUrl({ hostId: ownerHost.id, returnTo: `${APP_BASE}/admin/integrations`, switchAccount: true, gmail: !!hostGoogle?.gmailSend }));
  };

  // Emails go out from this Gmail: disconnecting stops them too, which the owner has to hear before deciding.
  const sendsFromGmail = data.integrations.email.resolved === 'gmail';
  const disconnect = async () => {
    const stoppedEmail = sendsFromGmail;
    try {
      await disconnectGoogle(ownerHost.id);
      await refresh();
      setCalendars(null);
      if (stoppedEmail) toast.warning('Google Calendar disconnected', 'Bookings will no longer be added to your calendar, and no emails go out until you connect again or set up Resend.');
      else toast.success('Google Calendar disconnected', 'Bookings will no longer be added to your calendar.');
    } catch (e) {
      toast.error('Could not disconnect', errorMessage(e));
      throw e;
    }
  };

  const saveCalendars = async (update: { busyCalendarIds?: string[]; writeCalendarId?: string }) => {
    if (calBusy) return;
    setCalBusy(true);
    try {
      apply.host(await updateHost(ownerHost.id, update));
    } catch (e) {
      toast.error('Your calendar choice was not saved', errorMessage(e));
    } finally {
      setCalBusy(false);
    }
  };

  const busyIds = hostGoogle?.busyCalendarIds ?? [];
  const writable = (calendars ?? []).filter((c) => c.accessRole === 'owner' || c.accessRole === 'writer');
  const stepsVisible = !connected || showSteps;

  const keyFields = (
    <div className="ix-form">
      <Field
        label="Client ID"
        hint={idLooksOff || fields['google.clientId'] ? undefined : 'Ends with .apps.googleusercontent.com'}
        error={idLooksOff ? 'This does not look like a client ID. It should end with .apps.googleusercontent.com' : fields['google.clientId']}
      >
        <SecretField
          plain
          fixed={env?.clientId}
          saved={g.configured}
          masked={g.clientIdMasked}
          value={clientId}
          onChange={(v) => {
            setClientId(v);
            setFields((f) => without(f, 'google.clientId'));
          }}
          placeholder="1234567890-abc123.apps.googleusercontent.com"
        />
      </Field>
      <Field label="Client secret" error={fields['google.clientSecret']}>
        <SecretField
          fixed={env?.clientSecret}
          saved={g.configured}
          value={clientSecret}
          onChange={(v) => {
            setClientSecret(v);
            setFields((f) => without(f, 'google.clientSecret'));
          }}
          placeholder="GOCSPX-..."
          onClear={g.configured ? () => setConfirmRemoveKeys(true) : undefined}
        />
      </Field>
      {env?.clientId || env?.clientSecret ? <EnvNote names="GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET" /> : null}
      {error ? (
        <Notice tone="danger" title="The keys were not saved">
          {error}
        </Notice>
      ) : null}
      {keysFixed ? null : (
        <div className="ix-actions">
          <Button variant={g.configured ? 'secondary' : 'primary'} disabled={!canSaveKeys || idLooksOff} loading={saving} loadingLabel="Saving" onClick={() => void saveKeys()}>
            Save keys
          </Button>
        </div>
      )}
    </div>
  );

  return (
    <IntegrationCard
      id="google"
      icon={<CalendarCheck size={20} />}
      title="Google Calendar"
      description="Checks when you are busy, puts each booking on your calendar with a Meet link, and invites the person who booked."
      status={status}
      open={open}
      onToggle={onToggle}
    >
      {connected && hostGoogle ? (
        <>
          <div className="ix-connected">
            <span className="ix-connected__icon" aria-hidden="true">
              <CircleCheck size={18} />
            </span>
            <div className="ix-connected__text">
              <p className="ix-connected__title">Connected as {hostGoogle.email}</p>
              <p className="ix-connected__desc">Bookings are added to this account. Your busy times there are never offered.</p>
              <ul className="ga-tags" aria-label="What this account does">
                <li>New meetings go here</li>
                {hostGoogle.gmailSend ? <li>Sends your emails</li> : null}
                {ownerHost.timezoneMode === 'google' ? <li>Sets your time zone</li> : null}
              </ul>
            </div>
            <div className="ix-connected__actions">
              <Button size="sm" variant="secondary" iconLeft={<RefreshCw size={14} />} loading={test.status === 'running'} loadingLabel="Checking" onClick={() => void runTest({ channel: 'google' })}>
                {extras.length > 0 ? 'Check all accounts' : 'Check connection'}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirmSwitch(true)}>
                Use a different Google account
              </Button>
              <Button size="sm" variant="ghost" iconLeft={<Unplug size={14} />} onClick={() => setConfirmDisconnect(true)}>
                Disconnect
              </Button>
            </div>
          </div>
          <TestResult state={test} />
          {hostGoogle.refreshExpiresAt ? <ExpiryNotice endsAt={hostGoogle.refreshExpiresAt} zone={ownerHost.timezone} onReconnect={() => connect()} /> : null}

          <IxBlock title="Calendars to check for conflicts">
            {calError ? (
              <Notice tone="danger">{calError}</Notice>
            ) : !calendars ? (
              <div className="ix-callist" aria-busy="true">
                <Skeleton height={20} width="56%" />
                <Skeleton height={20} width="40%" />
                <Skeleton height={20} width="48%" />
              </div>
            ) : (
              <>
                <ul role="list" className="ix-callist">
                  {calendars.map((c) => (
                    <li key={c.id}>
                      <Checkbox
                        checked={busyIds.includes(c.id) || (c.primary && busyIds.includes('primary'))}
                        disabled={calBusy}
                        onChange={(on) => {
                          const id = c.primary && busyIds.includes('primary') ? 'primary' : c.id;
                          const next = on ? [...busyIds, c.id] : busyIds.filter((x) => x !== id && x !== c.id);
                          void saveCalendars({ busyCalendarIds: next });
                        }}
                        label={
                          <span className="ix-cal">
                            <span className="ix-cal__dot" style={{ background: c.backgroundColor || 'var(--a-faint)' }} aria-hidden="true" />
                            <span className="ix-cal__name">{c.summary}</span>
                            {c.primary ? <span className="ix-cal__tag">Main</span> : null}
                          </span>
                        }
                      />
                    </li>
                  ))}
                </ul>
                {busyIds.length === 0 ? (
                  <Notice tone="warning">No calendar is checked, so people could book over your other plans. Tick at least one.</Notice>
                ) : null}
                <Field label="Add new meetings to" className="ix-narrow">
                  <Select
                    value={writable.some((c) => c.id === hostGoogle.writeCalendarId) ? hostGoogle.writeCalendarId : (writable.find((c) => c.primary)?.id ?? hostGoogle.writeCalendarId)}
                    disabled={calBusy}
                    onChange={(e) => void saveCalendars({ writeCalendarId: e.target.value })}
                    options={(writable.length ? writable : [{ id: hostGoogle.writeCalendarId, summary: hostGoogle.email, primary: true, accessRole: 'owner' }]).map((c) => ({ value: c.id, label: c.primary ? `${c.summary} (main)` : c.summary }))}
                  />
                </Field>
              </>
            )}
          </IxBlock>

          <button type="button" className="ix-toggle" aria-expanded={showSteps} onClick={() => setShowSteps((v) => !v)}>
            <ChevronRight size={15} aria-hidden="true" />
            {showSteps ? 'Hide the setup steps and keys' : 'Show the setup steps and keys'}
          </button>
        </>
      ) : null}

      {g.configured && ownerAccounts.length > 0 ? (
        <OtherGoogleAccounts
          host={ownerHost}
          api={accountsApi}
          voice={{ who: 'you' }}
          onHost={(h) => {
            apply.host(h);
            void refresh().catch(() => undefined);
          }}
        />
      ) : null}

      {keysGone && hostGoogle ? (
        <Notice tone="danger" title="Your calendar connection needs the Google keys">
          The client ID and client secret were removed, so your calendar cannot be read and no times are offered for meetings with you{hostGoogle.gmailSend ? '. No emails go out from your Gmail either' : ''}. Paste the same
          two keys again in step 5 below and the connection works again. If you use new keys, connect your calendar again after saving them.
        </Notice>
      ) : needsReconnect ? (
        <Notice tone="warning" title="Google asked us to sign in again" action={<Button size="sm" variant="primary" onClick={() => connect()}>Reconnect</Button>}>
          Until you do, no times are offered for meetings with you and new bookings cannot reach your calendar{hostGoogle?.gmailSend ? '. No emails go out from your Gmail either' : ''}.{' '}
          {endedOnItsDay(hostGoogle, Date.now())
            ? testingEndedAdvice(formatDateLong(Date.parse(hostGoogle!.refreshExpiresAt!), ownerHost.timezone || 'UTC'))
            : 'Reconnecting takes a few seconds. If this keeps happening, check step 3 below: the app must be published.'}
        </Notice>
      ) : null}

      {stepsVisible ? (
        <>
          {!g.configured && !keysGone ? (
            <p className="ix-lead">
              Google asks every site that reads a calendar to register itself once. It is free and takes about five minutes. You do this in Google Cloud, with the Google account that owns your calendar.
            </p>
          ) : null}
          <Steps>
            <Step title="Create a project in Google Cloud" done={g.configured}>
              <p>
                Open <Ext href="https://console.cloud.google.com/projectcreate">Google Cloud, New project</Ext> and create one. Any name works, for example "Meetings".
              </p>
            </Step>
            <Step title="Switch on the Calendar API" done={g.configured}>
              <p>
                Open <Ext href="https://console.cloud.google.com/apis/library/calendar-json.googleapis.com">Google Calendar API</Ext> and press <strong>Enable</strong>. If you want reminder emails to come from your Gmail address, also enable the{' '}
                <Ext href="https://console.cloud.google.com/apis/library/gmail.googleapis.com">Gmail API</Ext>.
              </p>
            </Step>
            <Step title="Fill in the consent screen, then publish it" done={g.configured}>
              <p>
                Open <Ext href="https://console.cloud.google.com/auth/overview">Google Auth Platform</Ext>, press <strong>Get started</strong>, choose <strong>External</strong> and finish the short form. Then open <strong>Audience</strong> and press{' '}
                <strong>Publish app</strong>, so the status reads "In production".
              </p>
              <Notice tone="warning" title="Do not skip publishing">
                While the app is in "Testing", Google ends the connection after 7 days. Bookings then stop reaching your calendar, and the people who book stop getting an invitation.
              </Notice>
              <p>
                When you (or a co-host such as Ian) connect, Google may show a screen that says "Google hasn't verified this app". That is normal: it is your own app, made in your own Google Cloud project, so
                Google has not reviewed it. Choose <strong>Advanced</strong>, then <strong>Go to</strong> your app's name, and continue.
              </p>
            </Step>
            <Step title="Create the sign-in client" done={g.configured}>
              <p>
                Open <Ext href="https://console.cloud.google.com/auth/clients">Clients</Ext>, press <strong>Create client</strong> and choose <strong>Web application</strong>. Under "Authorised redirect URIs" add this exact address:
              </p>
              <CopyField value={g.redirectUri} label="Redirect address for Google" copyLabel="Copy" />
            </Step>
            <Step title="Paste the two keys Google shows you" done={g.configured}>
              {keyFields}
            </Step>
            <Step title="Connect your calendar" done={connected}>
              {connected ? (
                <p>Done. You are connected as {extras.length > 0 ? accountsSummary(ownerHost) : hostGoogle?.email}.</p>
              ) : (
                <>
                  <p>{g.configured ? 'You will be taken to Google to allow access, then brought straight back here.' : 'Save the two keys first, then this button wakes up.'}</p>
                  <div className="ix-actions">
                    <Button variant="primary" disabled={!g.configured} iconLeft={<CalendarCheck size={16} />} onClick={() => connect()}>
                      {needsReconnect ? 'Reconnect Google Calendar' : 'Connect Google Calendar'}
                    </Button>
                  </div>
                </>
              )}
            </Step>
          </Steps>
        </>
      ) : null}

      <ConfirmDialog
        open={confirmDisconnect}
        onClose={() => setConfirmDisconnect(false)}
        onConfirm={disconnect}
        tone="danger"
        title="Disconnect Google Calendar?"
        description={
          <span className="ga-lines">
            <span className="ga-lines__line">
              {sendsFromGmail
                ? `The busy times in ${hostGoogle?.email ?? 'this account'} will no longer be checked and new bookings will not be added to your calendar. Meetings already booked stay where they are. Your emails are sent from this Gmail, so confirmations and reminders stop too until you connect again or set up Resend.`
                : `The busy times in ${hostGoogle?.email ?? 'this account'} will no longer be checked and new bookings will not be added to your calendar. Meetings already booked stay where they are.`}
            </span>
            {removalLines(mainPreview, { who: 'you' }, extras.length)
              .filter((l) => !l.startsWith('New meetings will not') && !l.startsWith('Your emails are sent'))
              .map((l) => (
                <span key={l} className="ga-lines__line">
                  {l}
                </span>
              ))}
          </span>
        }
        confirmLabel="Disconnect"
      />
      <ConfirmDialog
        open={confirmSwitch}
        onClose={() => setConfirmSwitch(false)}
        onConfirm={() => switchAccount()}
        title="Use a different Google account?"
        description={
          <span className="ga-lines">
            <span className="ga-lines__line">Google asks which account to use. The one you pick becomes the account new meetings are added to, and {hostGoogle?.email ?? 'this account'} is disconnected.</span>
            {mainPreview && mainPreview.upcomingEvents > 0 ? (
              <span className="ga-lines__line">
                {mainPreview.upcomingEvents === 1 ? '1 upcoming meeting is' : `${mainPreview.upcomingEvents} upcoming meetings are`} in {hostGoogle?.email}. They stay in that calendar, and changes to them will reach your invitees by email only.
              </span>
            ) : null}
          </span>
        }
        confirmLabel="Choose another account"
      />
      <ConfirmDialog
        open={confirmRemoveKeys}
        onClose={() => setConfirmRemoveKeys(false)}
        onConfirm={removeKeys}
        tone="danger"
        title="Remove the Google keys?"
        description={
          teamConnected
            ? 'Every connected Google Calendar stops working until you add the same keys again, and no times are offered for the meetings they are on. Nobody can connect or reconnect a calendar either.'
            : 'Nobody on your team will be able to connect or reconnect a Google Calendar until you add keys again.'
        }
        confirmLabel="Remove keys"
      />
    </IntegrationCard>
  );
}

// ═════════════════════════════ Email ═════════════════════════════

type Provider = SiteSettings['email']['provider'];

function EmailCard({ open, onToggle }: CardProps) {
  const { data, refresh, ownerHost } = useAdmin();
  const apply = useApply();
  const toast = useToast();
  const email = data.integrations.email;
  const google = data.integrations.google;
  const site = data.site;

  const [provider, setProvider] = useState<Provider>(site.email.provider);
  const [fromEmail, setFromEmail] = useState(site.email.fromEmail);
  const [key, setKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const keyFixed = !!data.integrations.environment?.resend.apiKey;
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [to, setTo] = useState(ownerHost.email || site.email.replyTo || '');
  const [test, runTest] = useIntegrationTest();

  useEffect(() => {
    setProvider(site.email.provider);
    setFromEmail(site.email.fromEmail);
  }, [site.email.provider, site.email.fromEmail]);

  const trouble = email.gmailProblem ?? gmailTrouble(ownerHost, google.configured);
  const status: IntegrationStatus =
    email.resolved === 'resend'
      ? { tone: 'success', label: 'Sending with Resend' }
      : email.resolved === 'gmail'
        ? { tone: 'success', label: 'Sending from Gmail' }
        : site.email.provider === 'none'
          ? { tone: 'neutral', label: 'Turned off' }
          : email.gmailProblem
            ? { tone: 'danger', label: 'Gmail cannot send' }
            : { tone: 'warning', label: 'Not sending yet' };

  const fromInvalid = fromEmail.trim() !== '' && !EMAIL.test(fromEmail.trim());
  const dirty = provider !== site.email.provider || fromEmail.trim() !== site.email.fromEmail || key.trim() !== '';
  const showResend = provider === 'resend' || provider === 'auto';
  const showGmail = provider === 'gmail' || provider === 'auto';

  const save = async () => {
    if (!dirty || saving || fromInvalid) return;
    setSaving(true);
    setError(null);
    setFields({});
    try {
      if (key.trim()) await saveIntegrations({ resend: { apiKey: key.trim() } });
      if (provider !== site.email.provider || fromEmail.trim() !== site.email.fromEmail) await saveSite({ email: { provider, fromEmail: fromEmail.trim() } });
      setKey('');
      await refresh();
      toast.success('Email settings saved');
    } catch (e) {
      const refused = refusal(e, ['resend.apiKey', 'email.fromEmail'], 'Your email settings could not be saved.');
      setFields(refused.fields);
      setError(refused.notice);
    } finally {
      setSaving(false);
    }
  };

  const removeKey = async () => {
    try {
      apply.integrations(await saveIntegrations({ resend: { apiKey: '' } }));
      await refresh();
      toast.success('Resend key removed');
    } catch (e) {
      toast.error('The key was not removed', errorMessage(e));
      throw e;
    }
  };

  const allowGmail = () => {
    window.location.assign(googleConnectUrl({ hostId: ownerHost.id, returnTo: `${APP_BASE}/admin/integrations`, gmail: true }));
  };

  return (
    <IntegrationCard id="email" icon={<Mail size={20} />} title="Email" description="Confirmations, reminders and follow-ups by email." status={status} open={open} onToggle={onToggle}>
      <RadioGroup<Provider>
        label="How should emails be sent?"
        value={provider}
        onChange={setProvider}
        options={[
          { value: 'auto', label: 'Choose for me', description: 'Uses Resend when a key is saved, otherwise your Gmail.' },
          { value: 'resend', label: 'Resend', description: 'A sending service. Best deliverability, from an address at your own domain.' },
          { value: 'gmail', label: 'My Gmail', description: 'Sends from the Google account you connected. Nothing else to set up.' },
          { value: 'none', label: 'Do not send emails', description: 'People still get the calendar invitation from Google.' },
        ]}
      />

      {showGmail ? (
        <IxBlock title="Gmail">
          {email.gmailAvailable ? (
            <p className="ix-ok">
              <Check size={15} aria-hidden="true" />
              <span>Allowed. Emails go out as {google.ownerEmail ?? 'your Google account'}.</span>
            </p>
          ) : trouble === 'keys_missing' ? (
            <Notice tone={email.resolved === 'none' ? 'danger' : 'warning'} title="Gmail cannot send right now">
              The Google keys were removed, and Gmail sends through your Google connection. Paste the same keys again in the Google Calendar card above.
            </Notice>
          ) : trouble === 'needs_reconnect' ? (
            <Notice
              tone={email.resolved === 'none' ? 'danger' : 'warning'}
              title="Gmail cannot send right now"
              action={
                <Button size="sm" variant="primary" onClick={allowGmail}>
                  Reconnect
                </Button>
              }
            >
              Google asked you to sign in again, so no emails go out from {google.ownerEmail ?? 'your Gmail'} until you reconnect.
            </Notice>
          ) : google.ownerConnected ? (
            <>
              <p className="ix-text">Your calendar is connected, but sending email needs one more permission from Google. Make sure the Gmail API is enabled (step 2 under Google Calendar).</p>
              <div className="ix-actions">
                <Button variant="secondary" iconLeft={<Mail size={15} />} onClick={allowGmail}>
                  Allow sending from Gmail
                </Button>
              </div>
            </>
          ) : (
            <p className="ix-text">
              Connect Google Calendar first, in the card above. Then come back here to allow sending from the same account.
            </p>
          )}
        </IxBlock>
      ) : null}

      {showResend && IS_ACCOUNT ? (
        <IxBlock title={`Email from ${PLATFORM_NAME}`}>
          <p className="ix-text">
            Confirmations and reminders go out from {PLATFORM_NAME} with your name as the sender, and replies come straight to you. There is nothing to set up. Connect your own Gmail above
            if you would rather send from it.
          </p>
        </IxBlock>
      ) : showResend ? (
        <IxBlock title="Resend">
          <Steps>
            <Step title="Create a Resend account" done={email.resendConfigured}>
              <p>
                Sign up at <Ext href="https://resend.com/signup">resend.com</Ext>. The free plan is enough for a personal booking page.
              </p>
            </Step>
            <Step title="Add your domain" done={email.resendConfigured}>
              <p>
                Under <Ext href="https://resend.com/domains">Domains</Ext>, add the domain you want to send from and copy the records it shows into your domain's DNS settings. Wait until it says Verified.
              </p>
            </Step>
            <Step title="Create an API key and paste it here" done={email.resendConfigured}>
              <p>
                Under <Ext href="https://resend.com/api-keys">API Keys</Ext> press Create. "Sending access" is all it needs.
              </p>
              <Field label="Resend API key" error={fields['resend.apiKey']}>
                <SecretField
                  fixed={keyFixed}
                  saved={email.resendConfigured}
                  value={key}
                  onChange={(v) => {
                    setKey(v);
                    setFields((f) => without(f, 'resend.apiKey'));
                  }}
                  placeholder="re_..."
                  onClear={email.resendConfigured ? () => setConfirmRemove(true) : undefined}
                />
              </Field>
              {keyFixed ? <EnvNote names="RESEND_API_KEY" /> : null}
            </Step>
            <Step title="Choose the address emails come from" done={email.resendConfigured && !!site.email.fromEmail}>
              <Field label="From address" hint="An address at the domain you verified, for example meetings@yourdomain.com." error={fromInvalid ? 'Please enter a full email address.' : fields['email.fromEmail']}>
                <Input
                  type="email"
                  inputMode="email"
                  autoComplete="off"
                  value={fromEmail}
                  placeholder="meetings@yourdomain.com"
                  onChange={(e) => {
                    setFromEmail(e.target.value);
                    setFields((f) => without(f, 'email.fromEmail'));
                  }}
                />
              </Field>
            </Step>
          </Steps>
        </IxBlock>
      ) : null}

      {error ? (
        <Notice tone="danger" title="Not saved">
          {error}
        </Notice>
      ) : null}
      <div className="ix-actions">
        <Button variant="primary" disabled={!dirty || fromInvalid} loading={saving} loadingLabel="Saving" onClick={() => void save()}>
          Save email settings
        </Button>
        <span className="ix-actions__note">
          The sender name and reply-to address are under <Link to="/admin/settings">Settings</Link>.
        </span>
      </div>

      <IxBlock title="Send a test">
        <div className="ix-test">
          <Field label="Send it to" className="ix-test__field">
            <Input type="email" inputMode="email" autoComplete="email" value={to} placeholder="you@example.com" onChange={(e) => setTo(e.target.value)} />
          </Field>
          <Button variant="secondary" iconLeft={<Send size={15} />} disabled={!EMAIL.test(to.trim())} loading={test.status === 'running'} loadingLabel="Sending" onClick={() => void runTest({ channel: 'email', to: to.trim() })}>
            Send test email
          </Button>
        </div>
        <TestResult state={test} />
      </IxBlock>

      <ConfirmDialog
        open={confirmRemove}
        onClose={() => setConfirmRemove(false)}
        onConfirm={removeKey}
        tone="danger"
        title="Remove the Resend key?"
        description="Emails will go out from your Gmail when that is allowed, otherwise they stop."
        confirmLabel="Remove key"
      />
    </IntegrationCard>
  );
}

// ═════════════════════════════ Twilio ═════════════════════════════

/** The Twilio card's status badge, exactly as it was before Telnyx. */
function twilioStatus(t: IntegrationsStatus['twilio'], site: SiteSettings): IntegrationStatus {
  const calls = canCall(t);
  const callback = calls ? callbackProblem(site.assistant, t.fromNumber) : null;
  return t.configured
    ? calls
      ? callback
        ? { tone: 'warning', label: 'Calls need a callback number' }
        : { tone: 'success', label: 'Connected' }
      : { tone: 'warning', label: 'Texts only' }
    : t.accountSidMasked
      ? { tone: 'warning', label: 'Needs a phone number' }
      : { tone: 'neutral', label: 'Not set up' };
}

function telnyxStatus(t: NonNullable<IntegrationsStatus['telnyx']>, site: SiteSettings): IntegrationStatus {
  const callback = t.calls ? callbackProblem(site.assistant, t.fromNumber) : null;
  if (!t.apiKeyMasked) return { tone: 'neutral', label: 'Not set up' };
  if (!t.configured) return { tone: 'warning', label: 'Needs a phone number' };
  if (!t.calls) return { tone: 'warning', label: 'Texts only' };
  if (callback) return { tone: 'warning', label: 'Calls need a callback number' };
  return t.smsEnabled ? { tone: 'success', label: 'Connected' } : { tone: 'success', label: 'Calls on, texts off' };
}

/** The API address the services post to: this account's own. */
function apiBase(i: IntegrationsStatus): string {
  return (i.apiBaseUrl ?? `${i.baseUrl.replace(/\/+$/, '')}/api`).replace(/\/+$/, '');
}

/**
 * Texts and reminder calls: one card, two services. The switch at the top says which one is in use (only one
 * is at a time) and shows its steps. Switching keeps the other service's saved details, unused.
 */
function PhoneCard({ open, onToggle }: CardProps) {
  const { data } = useAdmin();
  const apply = useApply();
  const toast = useToast();
  const line = phoneLine(data.integrations);
  const [switching, setSwitching] = useState(false);
  const assistant = data.site.assistant.name;
  // TELNYX_API_KEY in the deployment settings chooses Telnyx; the switch then cannot change it.
  const envChoice = !!data.integrations.environment?.telnyx?.apiKey;
  const status = line.provider === 'telnyx' ? telnyxStatus(data.integrations.telnyx ?? { configured: false, calls: false }, data.site) : twilioStatus(data.integrations.twilio, data.site);

  const choose = async (provider: PhoneProvider) => {
    if (provider === line.provider || switching) return;
    setSwitching(true);
    try {
      apply.integrations(await saveIntegrations({ phone: { provider } }));
      toast.success(provider === 'telnyx' ? 'Telnyx is now in use' : 'Twilio is now in use', 'Texts and reminder calls go through it from now on.');
    } catch (e) {
      toast.error('The phone service was not changed', errorMessage(e));
    } finally {
      setSwitching(false);
    }
  };

  return (
    <IntegrationCard
      id="twilio"
      icon={<MessageSquareText size={20} />}
      title="Texts and reminder calls"
      description={`${line.name} sends reminder texts and places the calls ${assistant} makes.`}
      status={status}
      open={open}
      onToggle={onToggle}
    >
      <div className="ix-provider">
        <p className="ix-text" id="phone-provider-label">
          Phone service in use. Only one is used at a time; the other keeps its saved details.
        </p>
        <SegmentedControl<PhoneProvider>
          aria-label="Phone service"
          value={line.provider}
          disabled={switching || envChoice}
          onChange={(value) => void choose(value)}
          options={[
            { value: 'twilio', label: 'Twilio' },
            { value: 'telnyx', label: 'Telnyx' },
          ]}
        />
        {envChoice ? <p className="ix-text">Telnyx is chosen in your deployment settings (TELNYX_API_KEY).</p> : null}
      </div>
      {line.provider === 'telnyx' ? <TelnyxSetup /> : <TwilioSetup />}
    </IntegrationCard>
  );
}

function TwilioSetup() {
  const { data } = useAdmin();
  const apply = useApply();
  const toast = useToast();
  const t = data.integrations.twilio;

  const [sid, setSid] = useState('');
  const [token, setToken] = useState('');
  const [from, setFrom] = useState(t.fromNumber ?? '');
  const [service, setService] = useState(t.messagingServiceSid ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const env = data.integrations.environment?.twilio;
  const edit = (set: (value: string) => void, key: string) => (value: string) => {
    set(value);
    setFields((f) => without(f, key));
  };
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [to, setTo] = useState('');
  const [test, runTest] = useIntegrationTest();

  useEffect(() => {
    setFrom(t.fromNumber ?? '');
    setService(t.messagingServiceSid ?? '');
  }, [t.fromNumber, t.messagingServiceSid]);

  const hasKeys = !!t.accountSidMasked;
  const calls = canCall(t);
  // Every call has to end with a number to call back on that is not the Twilio number (Settings, AI assistant).
  const callback = calls ? callbackProblem(data.site.assistant, t.fromNumber) : null;

  const fromClean = cleanPhone(from);
  const fromInvalid = fromClean !== '' && !E164.test(fromClean);
  // The same rule as the server: AC and 32 letters or digits.
  const sidOff = sid.trim() !== '' && !/^AC[0-9a-zA-Z]{32}$/.test(sid.trim());
  const dirty = sid.trim() !== '' || token.trim() !== '' || fromClean !== (t.fromNumber ?? '') || service.trim() !== (t.messagingServiceSid ?? '');
  const firstTime = !hasKeys;
  const complete = firstTime ? sid.trim() !== '' && token.trim() !== '' && (fromClean !== '' || service.trim() !== '') : true;

  const save = async () => {
    if (!dirty || !complete || saving || fromInvalid || sidOff) return;
    setSaving(true);
    setError(null);
    setFields({});
    try {
      const twilio: NonNullable<IntegrationsUpdate['twilio']> = {};
      if (sid.trim()) twilio.accountSid = sid.trim();
      if (token.trim()) twilio.authToken = token.trim();
      if (fromClean !== (t.fromNumber ?? '')) twilio.fromNumber = fromClean;
      if (service.trim() !== (t.messagingServiceSid ?? '')) twilio.messagingServiceSid = service.trim();
      apply.integrations(await saveIntegrations({ twilio }));
      setSid('');
      setToken('');
      toast.success('Twilio saved', 'Send yourself a test text to make sure it works.');
    } catch (e) {
      const refused = refusal(e, ['twilio.accountSid', 'twilio.authToken', 'twilio.fromNumber', 'twilio.messagingServiceSid'], 'Twilio could not be saved.');
      setFields(refused.fields);
      setError(refused.notice);
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    try {
      apply.integrations(await saveIntegrations({ twilio: { accountSid: '', authToken: '', fromNumber: '', messagingServiceSid: '' } }));
      toast.success('Twilio removed', 'Reminders now go by email only.');
    } catch (e) {
      toast.error('Twilio was not removed', errorMessage(e));
      throw e;
    }
  };

  const toClean = cleanPhone(to);
  const toValid = E164.test(toClean);
  const smsWebhook = `${apiBase(data.integrations)}/twilio/sms`;

  return (
    <>
      {!t.configured ? <p className="ix-lead">Until this is connected, reminders go out by email only. Twilio charges a small amount per text and per minute of calling.</p> : null}
      {callback ? (
        <Notice tone="warning" title="Add a callback number to place calls">
          {callback === 'twilio_number'
            ? 'The callback number is your Twilio number, which places the calls. Every call has to end with a different number people can call back on, so no reminder calls are placed until you change it. '
            : 'Every reminder call ends by saying a number people can call back on, and it cannot be your Twilio number. Until you add one, no reminder calls are placed. Texts and emails still go out. '}
          <Link className="adm-textlink" to="/admin/settings#callback">
            Add it in Settings, under AI assistant
          </Link>
          .
        </Notice>
      ) : null}
      {t.configured && !calls ? (
        <Notice tone="warning" title="Add a phone number to place calls">
          Texts go out through your Messaging Service, but reminder calls need a Twilio phone number of their own. Until you add one under "Your Twilio number" below, reminder calls are skipped.
        </Notice>
      ) : null}
      <Steps>
        <Step title="Create a Twilio account" done={hasKeys}>
          <p>
            Sign up at <Ext href="https://www.twilio.com/try-twilio">twilio.com</Ext> and upgrade to a paid account. A trial account only calls and texts numbers you have verified yourself, and plays a trial message first, so real reminders need a paid account.
          </p>
        </Step>
        <Step title="Get a phone number" done={t.configured && calls}>
          <p>
            Under <Ext href="https://console.twilio.com/us1/develop/phone-numbers/manage/search">Phone Numbers, Buy a number</Ext>, pick one that can do both <strong>SMS</strong> and <strong>Voice</strong>.
          </p>
          <p>
            Texting people in the United States needs a one-time registration, which Twilio walks you through under Messaging. A toll-free number needs toll-free verification: it takes about 3 to 5 business days, and Twilio lists no fee for it. A local number needs A2P 10DLC registration instead.
          </p>
        </Step>
        <Step title="Paste your Twilio details" done={t.configured}>
          <p>
            The Account SID and Auth Token are on the first page of the <Ext href="https://console.twilio.com/">Twilio Console</Ext>, under Account Info.
          </p>
          <div className="ix-form">
            <div className="adm-grid2">
              <Field label="Account SID" error={sidOff ? 'An Account SID starts with AC and has 34 characters.' : fields['twilio.accountSid']}>
                <SecretField plain fixed={env?.accountSid} saved={hasKeys} masked={t.accountSidMasked} value={sid} onChange={edit(setSid, 'twilio.accountSid')} placeholder="AC..." />
              </Field>
              <Field label="Auth token" error={fields['twilio.authToken']}>
                <SecretField fixed={env?.authToken} saved={hasKeys} value={token} onChange={edit(setToken, 'twilio.authToken')} placeholder="32 characters" onClear={hasKeys ? () => setConfirmRemove(true) : undefined} />
              </Field>
            </div>
            <div className="adm-grid2">
              <Field
                label="Your Twilio number"
                hint={env?.fromNumber ? 'Set in your deployment settings (TWILIO_FROM_NUMBER).' : 'With the country code, like +14155550123.'}
                error={fromInvalid ? 'Use the international format, for example +14155550123.' : fields['twilio.fromNumber']}
              >
                <Input type="tel" inputMode="tel" autoComplete="off" value={from} placeholder="+14155550123" disabled={!!env?.fromNumber} onChange={(e) => edit(setFrom, 'twilio.fromNumber')(e.target.value)} />
              </Field>
              <Field label="Messaging Service SID" optional hint="Only if you send texts through a Twilio Messaging Service." error={fields['twilio.messagingServiceSid']}>
                <Input autoComplete="off" spellCheck={false} value={service} placeholder="MG..." onChange={(e) => edit(setService, 'twilio.messagingServiceSid')(e.target.value)} />
              </Field>
            </div>
            {env?.accountSid || env?.authToken ? <EnvNote names="TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN" /> : null}
            {error ? (
              <Notice tone="danger" title="Not saved">
                {error}
              </Notice>
            ) : null}
            <div className="ix-actions">
              <Button variant={t.configured ? 'secondary' : 'primary'} disabled={!dirty || !complete || fromInvalid || sidOff} loading={saving} loadingLabel="Saving" onClick={() => void save()}>
                Save Twilio details
              </Button>
            </div>
          </div>
        </Step>
        <Step title="Let people reply to your texts">
          <p>
            In Twilio, open your number and find "A message comes in". Choose <strong>Webhook</strong>, method <strong>POST</strong>, and paste this address. Then a reply of "C" confirms the meeting and anything else gets the reschedule link.
          </p>
          <CopyField value={smsWebhook} label="Address for incoming texts" />
        </Step>
      </Steps>

      <IxBlock title="Send a test">
        <div className="ix-test">
          <Field label="Your mobile number" className="ix-test__field" error={toClean !== '' && !toValid ? 'Use the international format, for example +14155550123.' : undefined}>
            <Input type="tel" inputMode="tel" autoComplete="tel" value={to} placeholder="+14155550123" onChange={(e) => setTo(e.target.value)} />
          </Field>
          <Button variant="secondary" iconLeft={<MessageSquareText size={15} />} disabled={!t.configured || !toValid || test.status === 'running'} onClick={() => void runTest({ channel: 'sms', to: toClean })}>
            Send test text
          </Button>
          <Button variant="secondary" iconLeft={<PhoneCall size={15} />} disabled={!calls || !toValid || test.status === 'running'} onClick={() => void runTest({ channel: 'call', to: toClean })}>
            Call me
          </Button>
        </div>
        {!t.configured ? <p className="ix-text">Save your Twilio details first.</p> : !calls ? <p className="ix-text">A test call needs a Twilio phone number. Texts can be tested now.</p> : null}
        <TestResult state={test} />
      </IxBlock>

      <ConfirmDialog
        open={confirmRemove}
        onClose={() => setConfirmRemove(false)}
        onConfirm={remove}
        tone="danger"
        title="Remove Twilio?"
        description="Reminder texts and calls stop. Email reminders keep going."
        confirmLabel="Remove Twilio"
      />
    </>
  );
}

// ═════════════════════════════ Telnyx ═════════════════════════════

const TELNYX_APP_ID = /^\d{6,30}$/;
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
/** base64 of the 32 bytes of an Ed25519 key, as Telnyx's portal shows it */
const PUBLIC_KEY = /^[A-Za-z0-9+/]{43}=$/;

function TelnyxSetup() {
  const { data } = useAdmin();
  const apply = useApply();
  const toast = useToast();
  const t = data.integrations.telnyx ?? { configured: false, calls: false };
  const env = data.integrations.environment?.telnyx;
  const base = apiBase(data.integrations);
  const voiceUrl = `${base}/telnyx/voice/inbound`;
  const statusUrl = `${base}/telnyx/voice/status`;
  const smsUrl = `${base}/telnyx/sms`;

  const [apiKey, setApiKey] = useState('');
  const [from, setFrom] = useState(t.fromNumber ?? '');
  const [appId, setAppId] = useState(t.applicationId ?? '');
  const [publicKey, setPublicKey] = useState(t.publicKey ?? '');
  const [profile, setProfile] = useState(t.messagingProfileId ?? '');
  const [accountSid, setAccountSid] = useState(t.accountSid ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [to, setTo] = useState('');
  const [test, runTest] = useIntegrationTest();
  const edit = (set: (value: string) => void, key: string) => (value: string) => {
    set(value);
    setFields((f) => without(f, key));
  };

  useEffect(() => {
    setFrom(t.fromNumber ?? '');
    setAppId(t.applicationId ?? '');
    setPublicKey(t.publicKey ?? '');
    setProfile(t.messagingProfileId ?? '');
    setAccountSid(t.accountSid ?? '');
  }, [t.fromNumber, t.applicationId, t.publicKey, t.messagingProfileId, t.accountSid]);

  const hasKey = !!t.apiKeyMasked;
  const callback = t.calls ? callbackProblem(data.site.assistant, t.fromNumber) : null;
  const fromClean = cleanPhone(from);
  const fromInvalid = fromClean !== '' && !E164.test(fromClean);
  const appInvalid = appId.trim() !== '' && !TELNYX_APP_ID.test(appId.trim());
  const keyInvalid = publicKey.trim() !== '' && !PUBLIC_KEY.test(publicKey.trim());
  const profileInvalid = profile.trim() !== '' && !UUID.test(profile.trim());
  const accountInvalid = accountSid.trim() !== '' && !UUID.test(accountSid.trim());
  const changed = {
    fromNumber: fromClean !== (t.fromNumber ?? ''),
    applicationId: appId.trim() !== (t.applicationId ?? ''),
    publicKey: publicKey.trim() !== (t.publicKey ?? ''),
    messagingProfileId: profile.trim() !== (t.messagingProfileId ?? ''),
    accountSid: accountSid.trim() !== (t.accountSid ?? ''),
  };
  const dirty = apiKey.trim() !== '' || Object.values(changed).some(Boolean);
  const complete = hasKey || (apiKey.trim() !== '' && fromClean !== '');
  const invalid = fromInvalid || appInvalid || keyInvalid || profileInvalid || accountInvalid;

  const save = async () => {
    if (!dirty || !complete || invalid || saving) return;
    setSaving(true);
    setError(null);
    setFields({});
    try {
      const telnyx: NonNullable<IntegrationsUpdate['telnyx']> = {};
      if (apiKey.trim()) telnyx.apiKey = apiKey.trim();
      if (changed.fromNumber) telnyx.fromNumber = fromClean;
      if (changed.applicationId) telnyx.applicationId = appId.trim();
      if (changed.publicKey) telnyx.publicKey = publicKey.trim();
      if (changed.messagingProfileId) telnyx.messagingProfileId = profile.trim();
      if (changed.accountSid) telnyx.accountSid = accountSid.trim();
      apply.integrations(await saveIntegrations({ telnyx }));
      setApiKey('');
      toast.success('Telnyx saved', 'Send yourself a test text to make sure it works.');
    } catch (e) {
      const refused = refusal(
        e,
        ['telnyx.apiKey', 'telnyx.fromNumber', 'telnyx.applicationId', 'telnyx.publicKey', 'telnyx.messagingProfileId', 'telnyx.accountSid'],
        'Telnyx could not be saved.',
      );
      setFields(refused.fields);
      setError(refused.notice);
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    try {
      apply.integrations(await saveIntegrations({ telnyx: { apiKey: '', fromNumber: '', applicationId: '', publicKey: '', messagingProfileId: '', accountSid: '' } }));
      toast.success('Telnyx removed', 'Reminders now go by email only.');
    } catch (e) {
      toast.error('Telnyx was not removed', errorMessage(e));
      throw e;
    }
  };

  const [switchingTexts, setSwitchingTexts] = useState(false);
  const smsOn = t.smsEnabled === true;
  const setTexts = async (on: boolean) => {
    if (switchingTexts) return;
    setSwitchingTexts(true);
    try {
      apply.integrations(await saveIntegrations({ telnyx: { smsEnabled: on } }));
      toast.success(on ? 'Texts switched on' : 'Texts switched off', on ? 'Reminder texts go out through Telnyx.' : 'No texts go out through Telnyx. Calls are not affected.');
    } catch (e) {
      toast.error('Texts were not switched', errorMessage(e));
    } finally {
      setSwitchingTexts(false);
    }
  };

  const toClean = cleanPhone(to);
  const toValid = E164.test(toClean);
  const fixedNames = [
    env?.apiKey && 'TELNYX_API_KEY',
    env?.fromNumber && 'TELNYX_FROM_NUMBER',
    env?.applicationId && 'TELNYX_TEXML_APP_ID',
    env?.publicKey && 'TELNYX_PUBLIC_KEY',
    env?.messagingProfileId && 'TELNYX_MESSAGING_PROFILE_ID',
  ]
    .filter(Boolean)
    .join(', ');

  return (
    <>
      {!t.configured ? <p className="ix-lead">Until this is connected, reminders go out by email only. Telnyx charges a small amount per text and per minute of calling.</p> : null}
      {callback ? (
        <Notice tone="warning" title="Add a callback number to place calls">
          {callback === 'twilio_number'
            ? 'The callback number is your Telnyx number, which places the calls. Every call has to end with a different number people can call back on, so no reminder calls are placed until you change it. '
            : 'Every reminder call ends by saying a number people can call back on, and it cannot be your Telnyx number. Until you add one, no reminder calls are placed. Texts and emails still go out. '}
          <Link className="adm-textlink" to="/admin/settings#callback">
            Add it in Settings, under AI assistant
          </Link>
          .
        </Notice>
      ) : null}
      {t.configured && !t.calls ? (
        <Notice tone="warning" title="Add the TeXML Application and the public key to place calls">
          Texts can go out now. Reminder calls also need the TeXML Application ID and your Telnyx public key below. Until both are saved, reminder calls are skipped.
        </Notice>
      ) : null}
      <Steps>
        <Step title="Use your Telnyx account" done={hasKey}>
          <p>
            Sign in at <Ext href="https://portal.telnyx.com/">portal.telnyx.com</Ext>. An account you already use for another product works. Under <strong>API Keys</strong>, create a key for this booking page.
          </p>
        </Step>
        <Step title="Get a number and a Messaging Profile" done={t.configured}>
          <p>
            Under <strong>Numbers</strong>, buy a number that can do both <strong>SMS</strong> and <strong>Voice</strong>, or use one you have. Under <strong>Messaging</strong>, create a Messaging Profile, put the address below in its inbound webhook, and assign the number to it. Then a reply of "C" confirms the meeting and anything else gets the reschedule link.
          </p>
          <CopyField value={smsUrl} label="Messaging Profile webhook (texts people send)" />
          <p>
            Texting people in the United States needs a one-time registration: A2P 10DLC for a local number, or toll-free verification for a toll-free one. Telnyx walks you through it under Messaging.
          </p>
        </Step>
        <Step title="Create a TeXML Application for the calls" done={t.calls}>
          <p>
            Under <strong>Voice</strong>, <strong>Programmable Voice</strong>, create a <strong>TeXML Application</strong>. Set the voice method to <strong>POST</strong>, the webhook URL and the status callback to the addresses below (status method POST too). Give it an <strong>Outbound Voice Profile</strong> that allows the countries you call, then assign your number to this application.
          </p>
          <CopyField value={voiceUrl} label="Webhook URL (someone calls your number)" />
          <CopyField value={statusUrl} label="Status callback URL" />
          <p>
            Someone who calls the number hears that it only places automated reminders, and the number to call instead.
          </p>
        </Step>
        <Step title="Paste your Telnyx details" done={t.calls}>
          <p>
            The public key is under <strong>Keys and Credentials</strong>, <strong>Public Key</strong>. It proves that the messages reaching this page really come from Telnyx. It is not a secret.
          </p>
          <div className="ix-form">
            <div className="adm-grid2">
              <Field label="Telnyx API key" error={fields['telnyx.apiKey']}>
                <SecretField fixed={env?.apiKey} saved={hasKey} masked={t.apiKeyMasked} value={apiKey} onChange={edit(setApiKey, 'telnyx.apiKey')} placeholder="KEY..." onClear={hasKey ? () => setConfirmRemove(true) : undefined} />
              </Field>
              <Field
                label="Your Telnyx number"
                hint={env?.fromNumber ? 'Set in your deployment settings (TELNYX_FROM_NUMBER).' : 'With the country code, like +14155550123.'}
                error={fromInvalid ? 'Use the international format, for example +14155550123.' : fields['telnyx.fromNumber']}
              >
                <Input type="tel" inputMode="tel" autoComplete="off" value={from} placeholder="+14155550123" disabled={!!env?.fromNumber} onChange={(e) => edit(setFrom, 'telnyx.fromNumber')(e.target.value)} />
              </Field>
            </div>
            <div className="adm-grid2">
              <Field label="TeXML Application ID" error={appInvalid ? 'A TeXML Application ID is a long number.' : fields['telnyx.applicationId']}>
                <Input autoComplete="off" spellCheck={false} inputMode="numeric" value={appId} placeholder="1293384261075731499" disabled={!!env?.applicationId} onChange={(e) => edit(setAppId, 'telnyx.applicationId')(e.target.value)} />
              </Field>
              <Field label="Public key" error={keyInvalid ? 'Copy the whole key: 44 characters ending in =.' : fields['telnyx.publicKey']}>
                <Input autoComplete="off" spellCheck={false} value={publicKey} placeholder="44 characters ending in =" disabled={!!env?.publicKey} onChange={(e) => edit(setPublicKey, 'telnyx.publicKey')(e.target.value)} />
              </Field>
            </div>
            <div className="adm-grid2">
              <Field label="Messaging Profile ID" optional hint="Texts go out with this profile when it is set." error={profileInvalid ? 'Copy the ID from the profile, for example 0f512bda-ae1e-4597-8e11-e5f5686b97d3.' : fields['telnyx.messagingProfileId']}>
                <Input autoComplete="off" spellCheck={false} value={profile} placeholder="0f512bda-..." disabled={!!env?.messagingProfileId} onChange={(e) => edit(setProfile, 'telnyx.messagingProfileId')(e.target.value)} />
              </Field>
              <Field label="Account ID" optional hint="Found from the API key when left empty." error={accountInvalid ? 'An account ID looks like 6a9a7976-012e-45d2-9258-6f5dc68d861e.' : fields['telnyx.accountSid']}>
                <Input autoComplete="off" spellCheck={false} value={accountSid} placeholder="Found automatically" onChange={(e) => edit(setAccountSid, 'telnyx.accountSid')(e.target.value)} />
              </Field>
            </div>
            {fixedNames ? <EnvNote names={fixedNames} /> : null}
            {error ? (
              <Notice tone="danger" title="Not saved">
                {error}
              </Notice>
            ) : null}
            <div className="ix-actions">
              <Button variant={t.configured ? 'secondary' : 'primary'} disabled={!dirty || !complete || invalid} loading={saving} loadingLabel="Saving" onClick={() => void save()}>
                Save Telnyx details
              </Button>
            </div>
          </div>
        </Step>
      </Steps>

      <IxBlock title="Texts through Telnyx">
        {!smsOn ? (
          <Notice tone="warning" title="Texts are switched off until 10DLC approval">
            No text goes out through Telnyx, so a reminder text is skipped and its booking says why. Reminder calls are not affected. Switch texts on once Telnyx has approved your number for texting.
          </Notice>
        ) : null}
        <Switch
          checked={smsOn}
          disabled={!t.configured || switchingTexts || !!env?.smsEnabled}
          onChange={(on) => void setTexts(on)}
          label="Send texts through Telnyx"
          description={env?.smsEnabled ? 'Set in your deployment settings (TELNYX_SMS_ENABLED).' : !t.configured ? 'Save your Telnyx details first.' : 'Calls and texts go only to numbers in the US and Canada.'}
        />
      </IxBlock>

      <IxBlock title="Send a test">
        <div className="ix-test">
          <Field label="Your mobile number" className="ix-test__field" error={toClean !== '' && !toValid ? 'Use the international format, for example +14155550123.' : undefined}>
            <Input type="tel" inputMode="tel" autoComplete="tel" value={to} placeholder="+14155550123" onChange={(e) => setTo(e.target.value)} />
          </Field>
          <Button variant="secondary" iconLeft={<MessageSquareText size={15} />} disabled={!t.configured || !smsOn || !toValid || test.status === 'running'} onClick={() => void runTest({ channel: 'sms', to: toClean })}>
            Send test text
          </Button>
          <Button variant="secondary" iconLeft={<PhoneCall size={15} />} disabled={!t.calls || !toValid || test.status === 'running'} onClick={() => void runTest({ channel: 'call', to: toClean })}>
            Call me
          </Button>
        </div>
        {!t.configured ? <p className="ix-text">Save your Telnyx details first.</p> : !smsOn ? <p className="ix-text">A test text needs texts switched on above.{t.calls ? ' A test call works now.' : ''}</p> : !t.calls ? <p className="ix-text">A test call needs the TeXML Application ID and the public key. Texts can be tested now.</p> : null}
        <TestResult state={test} />
      </IxBlock>

      <ConfirmDialog
        open={confirmRemove}
        onClose={() => setConfirmRemove(false)}
        onConfirm={remove}
        tone="danger"
        title="Remove Telnyx?"
        description="Reminder texts and calls stop. Email reminders keep going."
        confirmLabel="Remove Telnyx"
      />
    </>
  );
}

// ═════════════════════════════ Voice assistant (Anthropic) ═════════════════════════════

function AssistantCard({ open, onToggle }: CardProps) {
  const { data, refresh } = useAdmin();
  const apply = useApply();
  const toast = useToast();
  const a = data.integrations.anthropic;
  const line = phoneLine(data.integrations);
  const site = data.site;
  const name = site.assistant.name;
  const owner = firstName(site.profile.name);

  const current = site.assistant.model || a.model;
  const known = MODELS.some((m) => m.id === current);
  const [model, setModel] = useState(known ? current : 'custom');
  const [custom, setCustom] = useState(known ? '' : current);
  const [key, setKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const keyFixed = !!data.integrations.environment?.anthropic.apiKey;
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [test, runTest] = useIntegrationTest();

  const chosen = model === 'custom' ? custom.trim() : model;
  const modelInvalid = model === 'custom' && !/^[a-z0-9][a-z0-9.@:-]{2,80}$/i.test(custom.trim());
  const dirty = key.trim() !== '' || (chosen !== current && !modelInvalid);
  const status: IntegrationStatus = a.configured ? { tone: 'success', label: 'Connected' } : { tone: 'neutral', label: 'Using the simple script' };

  const save = async () => {
    if (!dirty || saving || modelInvalid) return;
    setSaving(true);
    setError(null);
    setFields({});
    try {
      if (key.trim()) apply.integrations(await saveIntegrations({ anthropic: { apiKey: key.trim() } }));
      if (chosen !== current) await saveSite({ assistant: { model: chosen } });
      setKey('');
      await refresh();
      toast.success('Assistant settings saved');
    } catch (e) {
      const refused = refusal(e, ['anthropic.apiKey', 'assistant.model'], 'The assistant settings could not be saved.');
      setFields(refused.fields);
      // The model has a box of its own only when "Another model" is chosen.
      setError(refused.notice ?? (model !== 'custom' && refused.fields['assistant.model'] ? refused.fields['assistant.model'] : null));
    } finally {
      setSaving(false);
    }
  };

  const removeKey = async () => {
    try {
      apply.integrations(await saveIntegrations({ anthropic: { apiKey: '' } }));
      toast.success('Anthropic key removed', `${name} goes back to the simple script.`);
    } catch (e) {
      toast.error('The key was not removed', errorMessage(e));
      throw e;
    }
  };

  return (
    <IntegrationCard
      id="assistant"
      icon={<Bot size={20} />}
      title="Voice assistant"
      description={`Lets ${name} hold a real conversation on reminder calls, powered by Claude.`}
      status={status}
      open={open}
      onToggle={onToggle}
    >
      <div className="ix-compare">
        <div className="ix-compare__col">
          <p className="ix-compare__label">Without a key</p>
          <p className="ix-compare__text">{name} follows a simple script: "Press 1 to confirm, 2 for a link to reschedule, 3 to cancel."</p>
        </div>
        <div className="ix-compare__col is-on">
          <p className="ix-compare__label">With a key</p>
          <p className="ix-compare__text">
            {name} understands what people say. "I'm running ten minutes late" or "can we do Thursday instead?" get a sensible answer, and {owner} hears about it.
          </p>
        </div>
      </div>

      {!line.calls ? (
        <Notice tone="info">
          {line.provider === 'telnyx'
            ? 'Reminder calls also need Telnyx with a number, the TeXML Application and the public key, in the card above. You can add this key now and it will be used as soon as calls are on.'
            : 'Reminder calls also need Twilio with a phone number, in the card above. You can add this key now and it will be used as soon as calls are on.'}
        </Notice>
      ) : null}

      <Steps>
        <Step title="Open the Claude Console" done={a.configured}>
          <p>
            Go to <Ext href="https://platform.claude.com/">platform.claude.com</Ext> and sign in or create an account. Add a little credit under Billing so calls can run.
          </p>
        </Step>
        <Step title="Create an API key and paste it here" done={a.configured}>
          <p>Open API keys, press Create key, give it a name like "Meetings" and copy it. You only see it once.</p>
          <Field label="Anthropic API key" error={fields['anthropic.apiKey']}>
            <SecretField
              fixed={keyFixed}
              saved={a.configured}
              value={key}
              onChange={(v) => {
                setKey(v);
                setFields((f) => without(f, 'anthropic.apiKey'));
              }}
              placeholder="sk-ant-..."
              onClear={a.configured ? () => setConfirmRemove(true) : undefined}
            />
          </Field>
          {keyFixed ? <EnvNote names="ANTHROPIC_API_KEY" /> : null}
        </Step>
        <Step title="Choose the model">
          <div className="ix-form">
            <Field label="Model" hideLabel hint="The recommended model answers quickest, so callers wait the least after they speak. You can change this any time.">
              <Select value={model} onChange={(e) => setModel(e.target.value)} options={[...MODELS.map((m) => ({ value: m.id, label: m.label })), { value: 'custom', label: 'Another model' }]} />
            </Field>
            {model === 'custom' ? (
              <Field label="Model ID" error={custom.trim() !== '' && modelInvalid ? 'That does not look like a model ID.' : fields['assistant.model']} hint="Exactly as written in the Claude documentation.">
                <Input
                  autoComplete="off"
                  spellCheck={false}
                  autoCapitalize="off"
                  value={custom}
                  placeholder="claude-..."
                  onChange={(e) => {
                    setCustom(e.target.value);
                    setFields((f) => without(f, 'assistant.model'));
                  }}
                />
              </Field>
            ) : null}
          </div>
        </Step>
      </Steps>

      {error ? (
        <Notice tone="danger" title="Not saved">
          {error}
        </Notice>
      ) : null}
      <div className="ix-actions">
        <Button variant="primary" disabled={!dirty || modelInvalid} loading={saving} loadingLabel="Saving" onClick={() => void save()}>
          Save assistant settings
        </Button>
        <span className="ix-actions__note">
          {name}'s name, voice and calling hours are under <Link to="/admin/settings">Settings</Link>.
        </span>
      </div>

      <IxBlock title="Send a test">
        <div className="ix-test">
          <p className="ix-text ix-test__field">Sends one short message to Claude with your key and shows how long the answer took.</p>
          <Button variant="secondary" iconLeft={<Send size={15} />} disabled={!a.configured} loading={test.status === 'running'} loadingLabel="Testing" onClick={() => void runTest({ channel: 'anthropic' })}>
            Send test
          </Button>
        </div>
        <TestResult state={test} />
      </IxBlock>

      <ConfirmDialog
        open={confirmRemove}
        onClose={() => setConfirmRemove(false)}
        onConfirm={removeKey}
        tone="danger"
        title="Remove the Anthropic key?"
        description={`${name} will go back to the simple script on reminder calls.`}
        confirmLabel="Remove key"
      />
    </IntegrationCard>
  );
}

// ═════════════════════════════ page ═════════════════════════════

function Progress({ items }: { items: { id: CardId; label: string; done: boolean; icon: ReactNode }[] }) {
  const done = items.filter((i) => i.done).length;
  return (
    <nav className="ix-progress" aria-label="Connections">
      <p className="ix-progress__count">
        <strong>{done}</strong> of {items.length} connected
      </p>
      <ul role="list" className="ix-progress__list">
        {items.map((i) => (
          <li key={i.id}>
            <a href={`#${i.id}`} className={i.done ? 'ix-chip is-done' : 'ix-chip'}>
              <span className="ix-chip__icon" aria-hidden="true">
                {i.done ? <Check size={13} strokeWidth={3} /> : i.icon}
              </span>
              {i.label}
              <span className="u-vh">{i.done ? ', connected' : ', not connected yet'}</span>
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}

export default function IntegrationsPage() {
  const { data, refresh, ownerHost } = useAdmin();
  const toast = useToast();
  const navigate = useNavigate();
  const location = useLocation();
  const integ = data.integrations;

  const googleDone = integ.google.ownerConnected && ownerHost.google?.status !== 'needs_reconnect' && integ.google.configured;
  const emailDone = integ.email.resolved !== 'none';
  const line = phoneLine(integ);
  const twilioDone = line.configured && line.calls && !callbackProblem(data.site.assistant, line.fromNumber);
  const done: Record<CardId, boolean> = { google: googleDone, email: emailDone, twilio: twilioDone, assistant: integ.anthropic.configured };

  const [open, setOpen] = useState<Set<CardId>>(() => {
    const hash = window.location.hash.replace('#', '') as CardId;
    if (CARD_IDS.includes(hash)) return new Set([hash]);
    const first = CARD_IDS.find((id) => !done[id]);
    const opened = new Set<CardId>(first ? [first] : []);
    // A connection Google said will end: its notice is inside the card, so the card starts open.
    if (ownerHost.google?.refreshExpiresAt) opened.add('google');
    return opened;
  });

  const toggle = (id: CardId) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  // Back from Google: say what happened, then tidy the address bar.
  const handledReturn = useRef(false);
  const [returned, setReturned] = useState<string | null>(null);
  useEffect(() => {
    if (returned === null) return;
    setReturned(null);
    announceGoogleReturn(toast, returned, googleReason, (id) => findScreenAccount(data.hosts, id));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [returned]);
  useEffect(() => {
    if (!new URLSearchParams(location.search).has('google') || handledReturn.current) return;
    handledReturn.current = true;
    // Also says when the time zone changed with the connection (it then follows Google Calendar).
    const search = location.search;
    setOpen((prev) => new Set(prev).add('google'));
    navigate('/admin/integrations', { replace: true });
    // The hosts are read again first, so the toast can name an account that was just added.
    void refresh()
      .catch(() => undefined)
      .then(() => setReturned(search));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.search]);

  // Links like /admin/integrations#twilio open that card and bring it into view.
  useEffect(() => {
    const hash = location.hash.replace('#', '') as CardId;
    if (!CARD_IDS.includes(hash)) return;
    setOpen((prev) => (prev.has(hash) ? prev : new Set(prev).add(hash)));
    window.requestAnimationFrame(() => document.getElementById(hash)?.scrollIntoView({ block: 'start', behavior: 'smooth' }));
  }, [location.hash]);

  const keysGone = !!ownerHost.google && !integ.google.configured;
  const reconnect = ownerHost.google?.status === 'needs_reconnect' && !keysGone;

  return (
    <Page width="narrow">
      <PageHeader title="Integrations" description="Four connections make everything work. Each takes a few minutes, and you only do it once." />

      <Progress
        items={[
          { id: 'google', label: 'Calendar', done: done.google, icon: <CalendarCheck size={13} /> },
          { id: 'email', label: 'Email', done: done.email, icon: <Mail size={13} /> },
          { id: 'twilio', label: 'Texts and calls', done: done.twilio, icon: <MessageSquareText size={13} /> },
          { id: 'assistant', label: 'Voice assistant', done: done.assistant, icon: <Bot size={13} /> },
        ]}
      />

      {!ownerHost.google ? (
        <Notice
          tone="danger"
          title="Bookings are not reaching anyone's calendar"
          action={
            <Button size="sm" variant="primary" onClick={() => { setOpen((prev) => new Set(prev).add('google')); window.requestAnimationFrame(() => document.getElementById('google')?.scrollIntoView({ block: 'start', behavior: 'smooth' })); }}>
              {allAccounts(ownerHost).length > 0 ? 'Choose an account' : 'Set up Google Calendar'}
            </Button>
          }
        >
          {allAccounts(ownerHost).length > 0
            ? 'None of your Google accounts takes new meetings, so bookings are not added to your calendar and the people who book get no calendar invitation. Choose the account for new meetings in the Google Calendar card.'
            : 'Until you connect Google Calendar, bookings are not added to your calendar and the people who book get no calendar invitation. The Google Calendar card below walks you through it.'}
        </Notice>
      ) : keysGone ? (
        <Notice tone="danger" title="The Google keys are missing">
          Your calendar is still connected, but it cannot be used without the keys, so no times are offered for meetings with you. Open the Google Calendar card and paste the same keys again.
        </Notice>
      ) : reconnect ? (
        <Notice tone="warning" title="Your Google Calendar needs to be reconnected">
          Until then, no times are offered for meetings with you and new bookings cannot reach your calendar.{' '}
          {endedOnItsDay(ownerHost.google, Date.now())
            ? testingEndedAdvice(formatDateLong(Date.parse(ownerHost.google!.refreshExpiresAt!), ownerHost.timezone || 'UTC'))
            : 'Open the Google Calendar card and press Reconnect.'}
        </Notice>
      ) : null}

      <div className="ix-list">
        <GoogleCard open={open.has('google')} onToggle={() => toggle('google')} />
        <EmailCard open={open.has('email')} onToggle={() => toggle('email')} />
        <PhoneCard open={open.has('twilio')} onToggle={() => toggle('twilio')} />
        <AssistantCard open={open.has('assistant')} onToggle={() => toggle('assistant')} />
      </div>

      <p className="ix-foot">Keys are stored encrypted and are never shown again after you save them. To change one, press Replace.</p>
    </Page>
  );
}
