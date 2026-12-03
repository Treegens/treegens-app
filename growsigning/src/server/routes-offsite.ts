// The operator page's Backups card (src/app/app/operator/backups.tsx): what is set up, the last runs, the owner's
// backup key and "Back up now". Every route is for an operator with two-step login (operatorGate in routes-trust.ts).
// The private half of the key is made in the owner's browser and never comes here: the server is given the public
// half, and proves nothing more than that the browser could open a small value sealed to it (Check my key).
// Changing the key needs a current two-step code; a key replaced without the old key file waits before it is used.
import { route } from './router.ts';
import { bad } from './util.ts';
import { operatorGate } from './routes-trust.ts';
import { record } from './seclog.ts';
import { offsiteSettings } from '../lib/offsite.ts';
import { readPublicKey, keyIdOf, keyIdWords } from './offsitecrypt.ts';
import { overview, backupKey, makeChallenge, takeAnswer, noteChecked, storeKey, holdKey, cancelPending, backupNow, tellOperators, lastStarted, CHALLENGE_MINUTES, KEY_HOLD_HOURS } from './offsite.ts';
import { needCode, twoStepOn } from './twostep.ts';
import { momentForEmail } from '../lib/dates.ts';

const g = globalThis as any;

route('GET', '/operator/backups', (c) => {
  operatorGate(c);
  // code_needed: changing the key asks for a current two-step code from this operator.
  return { ...overview(), code_needed: twoStepOn(c.user) };
});

// A small value sealed to the current key. The browser opens it with the key file and posts the answer back. One for
// "Check my key" (purpose "check") and one for "Replace the key" (purpose "replace"), each for this operator only.
route('POST', '/operator/backups/challenge', async (c) => {
  operatorGate(c);
  const b = (await c.body()) || {};
  const ch = makeChallenge(b.purpose === 'replace' ? 'replace' : 'check', c.user.id);
  if (!ch) throw bad('There is no backup key yet. Make one first.', 409);
  return ch;
});

const EXPIRED = `The check of the key file ran out (it lasts ${CHALLENGE_MINUTES} minutes, and works once). Your file may well be the right one: pick it again.`;

route('POST', '/operator/backups/check', async (c) => {
  operatorGate(c);
  const b = (await c.body()) || {};
  const key = backupKey();
  if (!key) throw bad('There is no backup key yet. Make one first.', 409);
  const r = takeAnswer(b.answer, 'check', c.user.id);
  if (r === 'expired' || r === 'none') return { ok: false, expired: true, message: EXPIRED };
  if (r !== 'ok') {
    return { ok: false, message: `This key file does not open backups made now. The backups are sealed to the key with id ${keyIdWords(key.id)}. Check the id written at the top of your file, or try the other copy.` };
  }
  noteChecked();
  return { ok: true, message: `Your key file is the right one: it opens backups sealed to the key with id ${keyIdWords(key.id)}.` };
});

// A new public key. Every change needs a current two-step code (as other changes that matter do), not only the session.
// The first one is stored at once: there are no backups yet that another key could take. Replacing one needs either
// the answer to a challenge opened with the old key file (it proves the old file is at hand: used at once), or
// "lost_old_key": true. A key replaced without the old file waits KEY_HOLD_HOURS before backups use it, and every
// operator is emailed with a way to stop it, so a stolen operator login cannot quietly take the next backups.
route('POST', '/operator/backups/key', async (c) => {
  operatorGate(c);
  const b = (await c.body()) || {};
  if ((process.env.BACKUP_PUBLIC_KEY || '').trim())
    throw bad('BACKUP_PUBLIC_KEY is set in the server\'s settings, and that one is used. To change the key, change that setting where the server runs (and make the new key here first to get its text).', 409);
  const text = String(b.public_key || '').trim();
  const raw = readPublicKey(text);
  if (!raw) throw bad('That is not a backup public key. Make the key on this page again.');
  const old = backupKey();
  const newId = keyIdOf(raw);
  if (old && old.id === newId) return { ok: true, key_id: newId, unchanged: true };
  let how: 'first' | 'proved' | 'lost' = 'first';
  if (old) {
    if (b.proof !== undefined) how = 'proved';
    else if (b.lost_old_key === true) how = 'lost';
    else throw bad('There is a backup key already. To replace it, pick the old key file first, or say that it is lost.', 409);
  }
  await needCode(c, b.code, 'change the backup key');
  if (how === 'proved') {
    const r = takeAnswer(b.proof, 'replace', c.user.id);
    if (r === 'expired' || r === 'none') throw bad(`${EXPIRED} Nothing was changed.`, 409, { code: 'check_expired' });
    if (r !== 'ok') throw bad('The old key file did not open the check, so the key was not replaced. Pick the file of the key in use now, or say that it is lost.', 403);
  }
  const idWords = keyIdWords(newId);
  const who = `${c.user.name || 'An operator'} (${c.user.email})`;
  if (how === 'lost') {
    const p = holdKey(text, c.user.id);
    record('settings.changed', { c, details: { settings: { backup_key: { changed: true } }, change: `backup key replacement asked without the old key file, id ${keyIdWords(old!.id)} by ${idWords}, waits until ${p.until}` } });
    await tellOperators('A new backup key was asked for without the old key file', [
      `${who} asked to replace the backup key of this server, and said the old key file is lost. The new key's id is ${idWords}; the one in use is ${keyIdWords(old!.id)}.`,
      `Backups keep using the key in use for ${KEY_HOLD_HOURS} hours, until ${momentForEmail(p.until)}. Then the new key is used, unless an operator stops it.`,
      'If you did not expect this, stop it now: open the operator page, under Backups, and press "Stop the new key". Then check who did it, and set BACKUP_PUBLIC_KEY in the server\'s settings to the key you trust: that setting wins over this page.',
      'Backups made before stay readable only with the old key file. If it turns up, keep it.',
    ]);
    return { ok: true, key_id: newId, key_id_words: idWords, held_until: p.until };
  }
  storeKey(text, c.user.id);
  const change = how === 'first' ? `backup key made, id ${idWords}` : `backup key replaced, id ${keyIdWords(old!.id)} by ${idWords}, with the old key file`;
  record('settings.changed', { c, details: { settings: { backup_key: { changed: true } }, change } });
  const lines = [
    how === 'first' ? `${who} made the backup key of this server. Its id is ${idWords}.` : `${who} replaced the backup key of this server. The new key's id is ${idWords}; the old one was ${keyIdWords(old!.id)}.`,
    ...(how === 'proved' ? ['They showed the old key file first. Backups made before today stay readable only with the old key file: keep it as long as those backups are kept.'] : []),
    'From the next backup on, only the file of this key opens new backups. Keep it in two safe places. Nobody at GrowSigning can recover it.',
    'If you did not expect this, check who did it, and set BACKUP_PUBLIC_KEY in the server\'s settings to the key you trust: that setting wins over this page.',
  ];
  await tellOperators(how === 'first' ? 'The backup key was made' : 'The backup key was replaced', lines);
  return { ok: true, key_id: newId, key_id_words: idWords };
});

// Stops a key that waits (asked for without the old key file). Any operator may: stopping it changes nothing that is in use.
route('POST', '/operator/backups/key/cancel', async (c) => {
  operatorGate(c);
  const p = cancelPending();
  if (!p) return { ok: true, stopped: false };
  record('settings.changed', { c, details: { settings: { backup_key: { changed: false } }, change: `waiting backup key ${keyIdWords(p.key_id)} stopped` } });
  await tellOperators('The new backup key was stopped', [
    `${c.user.name || 'An operator'} (${c.user.email}) stopped the backup key with id ${keyIdWords(p.key_id)}, which was asked for without the old key file. Backups keep using the key in use.`,
  ]);
  return { ok: true, stopped: true };
});

// Starts a backup now (it runs on in the background). One at a time, like the timer's.
route('POST', '/operator/backups/run', async (c) => {
  operatorGate(c);
  const s = offsiteSettings();
  if (!s.on) throw bad(`Off-site backups are not set up: ${s.problems.join(' ') || 'set the BACKUP_S3_ settings first.'}`, 409);
  if (!backupKey()) throw bad('There is no backup key yet. Make one first.', 409);
  if (g.__offsiteBusy) return { started: false, message: 'A backup is running already.' };
  g.__offsiteLast = backupNow({ trigger: 'operator' }).catch((e) => ({ id: null, status: 'failed', error: String(e?.message || e) }));
  return { started: true, message: 'The backup started. It takes a few minutes; this page shows it when it is done.' };
});

export { lastStarted };
