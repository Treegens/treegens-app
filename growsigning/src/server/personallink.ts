// A person's own link with a readable address: growsigning.com/<name>/<key>.
//
//   <name> is the document's name (the share_links row of its envelope, sharelinks.ts), and <key> is eight letters and
//   digits that come out of that person's own signing token. The key is the secret: it opens exactly what the token
//   opens, for as long as the token lives, and stops when the token is replaced (a correction, a reassignment), like
//   the /sign/<token> link it stands for. The name alone opens nothing (the bare address asks "Who are you?" and a
//   code, sharelinks.ts), so a name that is easy to guess ("nda") gives nobody a way in.
//
//   A name renamed away stays kept for the same envelope (sharelinks.ts), so a link in an email sent before the rename
//   keeps working: any name the envelope ever had is looked up, not only the newest.
//
// Nothing here imports envelopes.ts, so envelopes.ts can use it while it loads.
import { all, get } from './db.ts';
import { hmac, baseUrl } from './util.ts';

export const PERSONAL_KEY_LENGTH = 8;
// Small letters and digits without the ones people misread when they copy a link by hand (0 o 1 l i).
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

/** The key of a signing token. The same token always gives the same key; nobody can work one out from the other. */
export function personalKey(token: string): string {
  const hex = hmac(`personal-link:${token}`);
  let n = BigInt(`0x${hex.slice(0, 24)}`);
  let out = '';
  for (let i = 0; i < PERSONAL_KEY_LENGTH; i++) {
    out += ALPHABET[Number(n % BigInt(ALPHABET.length))];
    n /= BigInt(ALPHABET.length);
  }
  return out;
}

export const isPersonalKey = (s: unknown): s is string => typeof s === 'string' && s.length === PERSONAL_KEY_LENGTH && [...s].every((ch) => ALPHABET.includes(ch));

/** The name an envelope's people's links use now: its share link's name, on or off. null when it has none. */
export function envelopeLinkName(envelopeId: string): string | null {
  return get("SELECT name FROM share_links WHERE kind='envelope' AND target_id=? AND ended_at IS NULL", envelopeId)?.name ?? null;
}

/** growsigning.com/<name>/<key> for this recipient when their envelope has a name, else null. */
export function personalUrlOf(r: any): string | null {
  if (!r?.token || !r.envelope_id) return null;
  const name = envelopeLinkName(r.envelope_id);
  return name ? `${baseUrl()}/${name}/${personalKey(r.token)}` : null;
}

/**
 * The signing token behind /<name>/<key>, or null. Looks among the people of the envelope that has (or had) the name,
 * the members of its signing groups, who each have a token of their own, and the tokens they had before.
 */
export function tokenOfPersonalLink(name: string, key: string): string | null {
  if (!isPersonalKey(key)) return null;
  const row = get("SELECT target_id FROM share_links WHERE name=? AND kind='envelope'", name);
  if (!row) return null;
  const e = get("SELECT id FROM envelopes WHERE id=? AND kind='envelope' AND hidden_at IS NULL AND purged_at IS NULL", row.target_id);
  if (!e) return null;
  // A token that was replaced (a correction, a reassignment) still leads somewhere: /sign/<old token> says the link
  // was replaced and offers a fresh one by email, as it does for the /sign/ link that was in the same email.
  const tokens = [
    ...all('SELECT token FROM recipients WHERE envelope_id=? AND token IS NOT NULL', e.id).map((x: any) => x.token),
    ...all('SELECT m.token FROM recipient_members m JOIN recipients r ON r.id=m.recipient_id WHERE r.envelope_id=? AND m.token IS NOT NULL', e.id).map((x: any) => x.token),
    ...all('SELECT t.token FROM retired_tokens t WHERE t.recipient_id IN (SELECT id FROM recipients WHERE envelope_id=?) ORDER BY t.retired_at DESC', e.id).map((x: any) => x.token),
  ];
  return tokens.find((t) => personalKey(t) === key) ?? null;
}
