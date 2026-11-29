/**
 * "Forgot your password?" by email: where the link goes, whether it can go at all, and the email itself.
 *
 * The link goes to the owner's address on file: the address their booking notices go to (Settings, "Send
 * my booking notices to", which is the owner's host record), else the main Google account they connected.
 * It is sent the way owner alerts are (jobs.ts deliverSiteAlert): through sendEmail, Resend first whenever
 * it is set up, else the Gmail chosen in the settings. The token travels only inside the link: it is never
 * stored (auth.ts keeps a keyed hash) and never logged, and neither is the address.
 */
import type { Ctx } from './ctx';
import { clearEmailReset, EMAIL_RESET_TTL_MIN, getAdminAuth, issueEmailReset } from './auth';
import { emailCanGoOut, renderEmailHtml, renderEmailText, sendEmail } from './email';
import { accountsOf, mainOf } from './googleAccounts';
import { getSite, listHosts } from './repo';
import { isEmail } from './validate';

/** The address a reset link goes to, or null when there is none on file. Never shown to a visitor. */
export async function resetAddress(ctx: Ctx): Promise<{ email: string; name: string } | null> {
  const [site, hosts] = await Promise.all([getSite(ctx), listHosts(ctx)]);
  const owner = hosts.find((h) => h.id === site.ownerHostId) ?? hosts.find((h) => h.role === 'owner') ?? null;
  if (!owner) return null;
  if (isEmail(owner.email)) return { email: owner.email.trim(), name: owner.name };
  const google = mainOf(owner)?.account.email;
  return isEmail(google) ? { email: google!.trim(), name: owner.name } : null;
}

/**
 * Every address that belongs to the owner: their own email (where booking notices go) and every Google
 * account they connected. A typed address gets a link only when it is one of these, so nobody can have a
 * link sent to an inbox of their own.
 */
export async function ownerAddresses(ctx: Ctx): Promise<{ emails: string[]; name: string } | null> {
  const [site, hosts] = await Promise.all([getSite(ctx), listHosts(ctx)]);
  const owner = hosts.find((h) => h.id === site.ownerHostId) ?? hosts.find((h) => h.role === 'owner') ?? null;
  if (!owner) return null;
  const all = [owner.email, ...accountsOf(owner).map((a) => a.account.email)].filter((e): e is string => isEmail(e)).map((e) => e.trim());
  return { emails: [...new Set(all.map((e) => e.toLowerCase()))].map((low) => all.find((e) => e.toLowerCase() === low)!), name: owner.name };
}

/** Whether "Forgot your password?" can email a link: the dashboard is set up, an address is on file and email can go out. */
export async function emailResetPossible(ctx: Ctx): Promise<boolean> {
  try {
    if (!(await getAdminAuth(ctx))) return false;
    if (!(await resetAddress(ctx))) return false;
    return await emailCanGoOut(ctx);
  } catch (err) {
    ctx.log('warn', 'auth: could not tell whether a reset link can be emailed', { error: err instanceof Error ? err.name : 'unknown' });
    return false;
  }
}

/** The address of the page that opens the link: https://<site>/meeting/admin/reset?t=<token>. */
export function resetLinkUrl(ctx: Ctx, token: string): string {
  return `${ctx.env.publicBaseUrl.replace(/\/+$/, '')}/admin/reset?t=${encodeURIComponent(token)}`;
}

/**
 * Issues a new link (which replaces any earlier one) and emails it. Runs after the visitor has had their
 * answer, which is the same whatever happens here. Never throws.
 */
export async function sendResetLink(ctx: Ctx, typed?: string): Promise<'sent' | 'not_set_up' | 'no_email' | 'not_on_file' | 'failed'> {
  try {
    if (!(await getAdminAuth(ctx))) {
      ctx.log('info', 'auth: a reset link was asked for before the dashboard was set up');
      return 'not_set_up';
    }
    let to = await resetAddress(ctx);
    if (typed !== undefined) {
      // The address the owner typed, when it is one of theirs. Any other address gets nothing, and a link
      // already on its way keeps working: a stranger typing addresses cannot end it.
      const mine = await ownerAddresses(ctx);
      const match = mine?.emails.find((e) => e.toLowerCase() === typed.trim().toLowerCase());
      if (!match) {
        ctx.log('info', 'auth: a reset link was asked for an address that is not on file');
        return 'not_on_file';
      }
      to = { email: match, name: mine!.name };
    }
    if (!to || !(await emailCanGoOut(ctx))) {
      // Nothing to send it with. A link asked for earlier still ends: every request replaces the one before.
      await clearEmailReset(ctx);
      ctx.log('info', 'auth: a reset link was asked for, but there is no way to email it');
      return 'no_email';
    }
    const issued = await issueEmailReset(ctx);
    if (!issued) return 'not_set_up';
    const site = await getSite(ctx);
    const siteName = site.profile.name.trim() || 'your booking page';
    const url = resetLinkUrl(ctx, issued.token);
    const content = {
      heading: 'Choose a new password',
      paragraphs: [
        `Someone asked for a new password for the ${siteName} dashboard. If that was you, open the link below and choose one.`,
        `The link works once, for the next ${EMAIL_RESET_TTL_MIN} minutes. Asking again sends a new link and the old one stops working.`,
        'If you did not ask for this, you can ignore this email. Your password stays as it is.',
      ],
      actions: [{ label: 'Choose a new password', url, primary: true }],
      footer: `Sent by the ${siteName} booking page.`,
      linkUrls: [url],
    };
    const result = await sendEmail(
      ctx,
      {
        to: to.email,
        toName: to.name,
        subject: 'Your link to choose a new password',
        text: renderEmailText(content),
        html: renderEmailHtml({ ...content, site, preheader: `It works once, for the next ${EMAIL_RESET_TTL_MIN} minutes.` }),
      },
      // Like an alert: Resend first whenever it is set up, so a broken Google connection does not lock the owner out.
      { preferResend: true },
    );
    if (result.ok) {
      ctx.log('info', 'auth: a reset link was emailed', { provider: result.provider });
      return 'sent';
    }
    ctx.log('warn', 'auth: a reset link could not be emailed', { provider: result.provider, reason: result.skipped ?? 'send failed' });
    return 'failed';
  } catch (err) {
    ctx.log('warn', 'auth: a reset link could not be sent', { error: err instanceof Error ? err.name : 'unknown' });
    return 'failed';
  }
}
