// Off-site backups and the owner's backup key, for the people who run the server, as part of /api/openapi.json
// (routes-offsite.ts). Kept apart so the main description stays readable; openapi.ts spreads it into its paths.
const err = { description: 'Error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } };
const ok = (schema: any) => ({ 200: { description: 'OK', content: { 'application/json': { schema } } }, default: err });
const body = (schema: any) => ({ required: true, content: { 'application/json': { schema } } });
const str = { type: 'string' };
const OPERATOR = 'Only for a confirmed login listed in OPERATOR_EMAILS, signed in with two-step login (anyone else gets 404). ';

export const offsitePaths = () => ({
  '/operator/backups': {
    get: {
      tags: ['Operator'], summary: 'Off-site backups: what is set up, the backup key and the last runs',
      description: `${OPERATOR}"asked" is true when any BACKUP_S3_ setting is set and "on" when all of them are and make sense ("problems" says what is wrong, naming the setting, never its value). "destination": the provider, its country, the region, the address and bucket, how many days each copy is kept and the hour (UTC) it runs. "key": the id of the public key backups are sealed to, whether it comes from BACKUP_PUBLIC_KEY ("setting", which wins) or from this page ("page"), and when the owner last showed the key file that opens it ("checked_at"). "key.public_key": the public key itself, to copy into BACKUP_PUBLIC_KEY; "key_pinned": whether BACKUP_PUBLIC_KEY is set (until it is, the page can change the key). "pending_key": a key asked for without the old key file that waits until "until" before backups use it, or null. "signer": the public half of this server's Ed25519 signing key for the manifests ("gsbs1." and 43 characters), written into key files made on the page. "code_needed": whether changing the key asks this operator for a current two-step code. "old_keys": keys replaced before, by id, with the days they were used. "runs": the last 14 runs, newest first: start and end, "status" (running, ok, failed, stopped: the server restarted during it), the object made (backups/<day>/<random>.gsb), its size, the number of stored files in it, "write_once" (true when the storage accepted the lock until "retain_until", false when it refused it, null before it was asked) and, when false, "lock_words" (whether the bucket refused the lock or the key may not set it), the key id and, when it failed, what went wrong in words. No key, secret or anything about a person is in the answer.`,
      responses: ok({ type: 'object' }),
    },
  },
  '/operator/backups/challenge': {
    post: {
      tags: ['Operator'], summary: 'A small value sealed to the backup key, for "Check my key"',
      description: `${OPERATOR}"sealed" is 32 random bytes sealed to the current public key in the format of the backups (kind 3, src/server/offsitecrypt.ts), in base64. "purpose" is "check" (the default) for /operator/backups/check, or "replace" for the "proof" of /operator/backups/key; each operator has one of each, so asking for one does not use up the other. The owner's browser opens it with the key file and posts the opened value. It works once and for ${10} minutes. 409 when there is no key yet.`,
      requestBody: { required: false, content: { 'application/json': { schema: { type: 'object', properties: { purpose: { type: 'string', enum: ['check', 'replace'] } } } } } },
      responses: ok({ type: 'object', properties: { sealed: str, key_id: str, expires_at: str } }),
    },
  },
  '/operator/backups/check': {
    post: {
      tags: ['Operator'], summary: 'Check my key: the opened challenge',
      description: `${OPERATOR}"answer" is the opened value in base64url. "ok" true when it is right: the key file the owner picked opens the backups made now, and the day is noted. "expired" true when the check ran out or was not asked for (the file may well be right). The private key never leaves the browser.`,
      requestBody: body({ type: 'object', required: ['answer'], properties: { answer: str } }),
      responses: ok({ type: 'object', properties: { ok: { type: 'boolean' }, expired: { type: 'boolean' }, message: str } }),
    },
  },
  '/operator/backups/key': {
    post: {
      tags: ['Operator'], summary: 'Store the public half of a backup key made in the browser',
      description: `${OPERATOR}"public_key" is "gsbk1." and the 65-byte uncompressed P-256 point in base64url. With two-step login on, every change needs "code", a current code from the authenticator app (403 code "code_needed" without it, 401 when it is wrong). The first key is stored as it is. Replacing one needs "proof" (the opened "replace" challenge of the current key, which shows the old key file is at hand: used at once) or "lost_old_key": true (the new key waits 48 hours, until "held_until", before backups use it; every operator is emailed and can stop it with /operator/backups/key/cancel). Every operator is emailed and the operator's security record gets a line. 409 when BACKUP_PUBLIC_KEY is set (it wins: change it where the server runs), when a key exists and neither proof nor lost_old_key is given, or when the check ran out (code "check_expired"); 403 when the proof is wrong.`,
      requestBody: body({ type: 'object', required: ['public_key'], properties: { public_key: str, proof: str, lost_old_key: { type: 'boolean' }, code: str } }),
      responses: ok({ type: 'object', properties: { ok: { type: 'boolean' }, key_id: str, key_id_words: str, unchanged: { type: 'boolean' }, held_until: str } }),
    },
  },
  '/operator/backups/key/cancel': {
    post: {
      tags: ['Operator'], summary: 'Stop a backup key that waits',
      description: `${OPERATOR}Stops a key asked for without the old key file before its 48 hours are over. Backups keep using the key in use. Every operator is emailed. "stopped" is false when no key was waiting.`,
      responses: ok({ type: 'object', properties: { ok: { type: 'boolean' }, stopped: { type: 'boolean' } } }),
    },
  },
  '/operator/backups/run': {
    post: {
      tags: ['Operator'], summary: 'Start an off-site backup now',
      description: `${OPERATOR}It runs in the background, one at a time; the answer says whether it started. 409 when backups are not set up or there is no key yet.`,
      responses: ok({ type: 'object', properties: { started: { type: 'boolean' }, message: str } }),
    },
  },
});
