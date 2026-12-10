/**
 * The phone service in use, as the dashboard reads it from the integrations status: Twilio or Telnyx, and
 * whether texts and calls work. An answer from before Telnyx existed has no `phone`, and means Twilio.
 */
import type { IntegrationsStatus, PhoneProvider } from './types';

export interface PhoneLine {
  provider: PhoneProvider;
  /** "Twilio" or "Telnyx", for sentences */
  name: 'Twilio' | 'Telnyx';
  configured: boolean;
  calls: boolean;
  fromNumber?: string;
}

export function phoneLine(i: Pick<IntegrationsStatus, 'phone' | 'twilio'>): PhoneLine {
  if (i.phone) return { ...i.phone, name: i.phone.provider === 'telnyx' ? 'Telnyx' : 'Twilio' };
  const t = i.twilio;
  return { provider: 'twilio', name: 'Twilio', configured: t.configured, calls: t.calls ?? (t.configured && !!t.fromNumber), ...(t.fromNumber ? { fromNumber: t.fromNumber } : {}) };
}
