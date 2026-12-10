/**
 * Which phone service an account uses for texts and reminder calls: Twilio (the default, and everything
 * saved before Telnyx existed) or Telnyx. Only one is in use at a time; the other's saved details stay
 * where they are, unused, so switching back needs nothing typed again.
 */
import type { PhoneProvider } from '../../shared/types';
import type { Ctx } from './ctx';
import { getSecrets } from './repo';
import { getTelnyxAccount, telnyxFeaturesOf } from './telnyx';
import { getTwilioAccount, twilioFeatures } from './twilio';

export async function phoneProvider(ctx: Ctx): Promise<PhoneProvider> {
  return (await getSecrets(ctx)).phone?.provider === 'telnyx' ? 'telnyx' : 'twilio';
}

export function providerLabel(provider: PhoneProvider): 'Twilio' | 'Telnyx' {
  return provider === 'telnyx' ? 'Telnyx' : 'Twilio';
}

/** What the phone service in use can do right now. */
export async function phoneFeatures(ctx: Ctx): Promise<{ sms: boolean; calls: boolean }> {
  if ((await phoneProvider(ctx)) === 'telnyx') return telnyxFeaturesOf(await getTelnyxAccount(ctx));
  return twilioFeatures(ctx);
}

/** The number texts and calls come from with the service in use ('' when none is saved). */
export async function phoneFromNumber(ctx: Ctx): Promise<string> {
  if ((await phoneProvider(ctx)) === 'telnyx') return (await getTelnyxAccount(ctx))?.fromNumber ?? '';
  return (await getTwilioAccount(ctx))?.fromNumber ?? '';
}
