'use client';
// The "Backups" card on /app/operator (GET /api/operator/backups, src/server/routes-offsite.ts): where the daily
// off-site copy goes, the owner's backup key, and the last runs. Drawn only when a BACKUP_S3_ setting is set; the route
// answers 404 to anyone who is not an operator with two-step login, and then nothing is drawn.
//
// The key is made right here, in this browser (src/lib/backupkey.ts): the private half is offered as a file to save
// and is never sent; the server is given the public half. "Check my key" opens a small value the server sealed to the
// public key and sends back what was in it. Everything this needs is allowed by the site's Content-Security-Policy
// as it is (WebCrypto, a file picked by the person, a download from memory), so nothing is loosened for it.
import { useState } from 'react';
import { api, useLoad, fmtDate, oops, toast } from '@/components/ui';
import { CodeField } from '@/components/TwoStep';
import { makeBackupKey, answerChallenge, readKeyFile, needsPassphrase, keyIdWords, PASSPHRASE_MIN, type MadeKey, type OpenedKey } from '@/lib/backupkey';

type Run = { id: number; started_at: string; ended_at: string | null; status: 'running' | 'ok' | 'failed' | 'stopped'; trigger: string; object: string | null; bytes: number | null; files: number | null; write_once: boolean | null; lock_words: string | null; retain_until: string | null; key_id: string | null; error: string | null };
type State = {
  asked: boolean; on: boolean; problems: string[];
  destination: { provider: string | null; country: string | null; region: string | null; endpoint: string; bucket: string; retain_days: number; hour_utc: number } | null;
  key: { id: string; id_words: string; source: 'setting' | 'page'; set_at: string | null; checked_at: string | null; public_key: string } | null;
  key_setting_bad: boolean; key_pinned: boolean; code_needed: boolean; signer: string | null;
  pending_key: { key_id: string; id_words: string; from: string; until: string } | null;
  old_keys: { key_id: string; id_words: string; from: string | null; until: string }[];
  runs: Run[]; last_ok_at: string | null; late: boolean; running: boolean;
};

const STATUS: Record<Run['status'], string> = { running: 'Running', ok: 'Done', failed: 'Failed', stopped: 'Stopped by a restart' };
const mb = (n: number | null) => (n === null ? '' : `${(n / 1e6).toFixed(1)} MB`);

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
const pickText = (e: React.ChangeEvent<HTMLInputElement>) => e.target.files?.[0]?.text() ?? Promise.resolve('');

export function BackupsCard() {
  const [d, reload] = useLoad<State | null>(() => api('/operator/backups').catch(() => null));
  const [made, setMade] = useState<MadeKey | null>(null);
  const [mode, setMode] = useState<'new' | 'proved' | 'lost' | null>(null);
  // The old key file, opened in this browser (its key cannot be exported again). The check that proves it is asked
  // for only when "Use this key" is pressed, so taking time to store the new file never makes it run out.
  const [oldKey, setOldKey] = useState<OpenedKey | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState('');
  const [pass, setPass] = useState({ one: '', two: '' });
  // A key file protected with a passphrase waits here until the passphrase is typed.
  const [ask, setAsk] = useState<{ text: string; then: (k: OpenedKey) => Promise<void> } | null>(null);
  const [typed, setTyped] = useState('');
  const [checkSays, setCheckSays] = useState<{ ok: boolean; message: string } | null>(null);
  if (!d || !d.asked) return null;

  const start = async (how: 'new' | 'proved' | 'lost') => {
    if (pass.one && (pass.one !== pass.two || pass.one.length < PASSPHRASE_MIN)) throw new Error(pass.one !== pass.two ? 'The two passphrases are not the same.' : `A passphrase needs at least ${PASSPHRASE_MIN} characters.`);
    const k = await makeBackupKey(new Date(), location.origin, { signer: d.signer, passphrase: pass.one || null });
    setPass({ one: '', two: '' });
    download(k.fileName, k.fileText);
    setMade(k);
    setMode(how);
    setSaved(false);
  };
  const reset = () => (setMade(null), setMode(null), setOldKey(null), setCode(''));
  const useKey = async () => {
    if (!made) return;
    setBusy(true);
    try {
      let extra: any = {};
      if (mode === 'proved' && oldKey) {
        const ch = await api('/operator/backups/challenge', { body: { purpose: 'replace' } });
        extra = { proof: await answerChallenge(oldKey, ch.sealed) };
      } else if (mode === 'lost') extra = { lost_old_key: true };
      const r = await api('/operator/backups/key', { body: { public_key: made.publicKey, ...extra, ...(d.code_needed ? { code } : {}) } });
      toast(r.held_until ? `The new key waits until ${fmtDate(r.held_until, true)}. Every operator was emailed and can stop it.` : 'The backup key is in use. The other operators were emailed.');
      reset();
      reload();
    } catch (x) {
      oops(x);
    } finally {
      setBusy(false);
    }
  };
  // Opens a picked key file in this browser, asking for its passphrase first when it has one.
  const openFile = async (text: string, then: (k: OpenedKey) => Promise<void>) => {
    if (needsPassphrase(text)) {
      setTyped('');
      setAsk({ text, then });
      return;
    }
    await then(await readKeyFile(text));
  };
  const check = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const text = await pickText(e);
    e.target.value = '';
    setCheckSays(null);
    openFile(text, async (k) => {
      const ch = await api('/operator/backups/challenge', { body: { purpose: 'check' } });
      setCheckSays(await api('/operator/backups/check', { body: { answer: await answerChallenge(k, ch.sealed) } }));
      reload();
    }).catch((x: any) => setCheckSays({ ok: false, message: x?.message || 'The key could not be checked.' }));
  };
  const proveOld = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const text = await pickText(e);
    e.target.value = '';
    openFile(text, async (k) => {
      if (d.key && k.keyId !== d.key.id) throw new Error(`This is the file of the key with id ${keyIdWords(k.keyId)}. The key in use is ${d.key.id_words}. Pick its file.`);
      setOldKey(k);
      await start('proved');
    }).catch(oops);
  };
  const typedPassphrase = () => {
    if (!ask) return;
    const a = ask;
    readKeyFile(a.text, typed)
      .then((k) => (setAsk(null), setTyped(''), a.then(k)))
      .catch(oops);
  };
  const lost = () => {
    if (window.confirm(`Make a new key without the old key file? It waits 48 hours before backups use it, and every operator is emailed and can stop it. Backups made before can then only be read with the old key file, if it ever turns up.`)) start('lost').catch(oops);
  };
  const stopPending = () => {
    setBusy(true);
    api('/operator/backups/key/cancel', { method: 'POST' }).then(() => (toast('The new key was stopped. Backups keep using the key in use.'), reload())).catch(oops).finally(() => setBusy(false));
  };
  const runNow = () => {
    setBusy(true);
    api('/operator/backups/run', { method: 'POST' }).then((r) => (toast(r.message), setTimeout(reload, 1500))).catch(oops).finally(() => setBusy(false));
  };

  const dest = d.destination!;
  const lastOk = d.runs.find((r) => r.status === 'ok');
  const passFields = (
    <details style={{ margin: '8px 0' }}>
      <summary className="small">Protect the file with a passphrase (optional)</summary>
      <p className="small muted" style={{ margin: '4px 0' }}>Then the file alone opens nothing. Keep the passphrase apart from the file. If both are lost, no backup can be read.</p>
      <div className="row wrap" style={{ gap: 8 }}>
        <label className="f"><span>Passphrase</span><input type="password" autoComplete="new-password" value={pass.one} onChange={(e) => setPass({ ...pass, one: e.target.value })} /></label>
        <label className="f"><span>The same again</span><input type="password" autoComplete="new-password" value={pass.two} onChange={(e) => setPass({ ...pass, two: e.target.value })} /></label>
      </div>
    </details>
  );
  return (
    <div className="card" id="backups">
      <h2>Backups</h2>
      <p className="muted small" style={{ margin: '4px 0 10px' }}>
        Every day at {String(dest.hour_utc).padStart(2, '0')}:00 UTC the server makes one copy of the database and every stored file, encrypts it to the backup key below, and sends it to {dest.provider || 'the storage in BACKUP_S3_ENDPOINT'}{dest.country ? ` (${dest.country})` : ''}{dest.region ? ` in ${dest.region}` : ''}. Each copy is kept for {dest.retain_days} days. Bucket {dest.bucket}.
      </p>
      {d.problems.length > 0 && <div className="notice warn small" role="status">{d.problems.join(' ')}</div>}
      {d.late && <div className="notice warn small" role="status" style={{ marginTop: 8 }}>No backup has succeeded in the last 26 hours. The runs below say why.</div>}
      {lastOk && (
        <p className="small" style={{ margin: '8px 0' }}>
          Last good copy: {fmtDate(lastOk.ended_at, true)}, {mb(lastOk.bytes)}, {lastOk.files} stored files.{' '}
          {lastOk.write_once ? `The storage locked it until ${fmtDate(lastOk.retain_until)}: nobody can change or delete it before then.` : lastOk.lock_words}
        </p>
      )}

      <h3 style={{ marginTop: 14 }}>Backup key</h3>
      {d.key_setting_bad && <div className="notice warn small" role="status">BACKUP_PUBLIC_KEY is set but is not a backup key, so nothing can be sealed. Copy it again, or take the setting out and make the key here.</div>}
      {d.pending_key && (
        <div className="notice warn small" role="alert" style={{ marginTop: 8 }}>
          A new backup key (id {d.pending_key.id_words}) was asked for on {fmtDate(d.pending_key.from, true)} without the old key file. Backups use it from {fmtDate(d.pending_key.until, true)}, unless it is stopped.{' '}
          <button className="btn sm" disabled={busy} onClick={stopPending}>Stop the new key</button>
        </div>
      )}
      {!d.key && !made && !d.key_setting_bad && (
        <>
          <p className="small" style={{ margin: '4px 0 8px' }}>The backups are encrypted to a key that only you hold, so the storage company cannot read them. This button makes the key in this browser and saves it as a file. The file never leaves your computer: the server only gets the half that encrypts, not the half that opens a backup.</p>
          {passFields}
          <button className="btn primary" onClick={() => start('new').catch(oops)}>Make the backup key</button>
        </>
      )}
      {d.key && !made && (
        <>
          <p className="small" style={{ margin: '4px 0 8px' }}>
            New backups are locked to the key with id <b>{d.key.id_words}</b>{d.key.source === 'setting' ? ', set in BACKUP_PUBLIC_KEY' : d.key.set_at ? `, made on ${fmtDate(d.key.set_at)}` : ''}. {d.key.checked_at ? `You last showed its file on ${fmtDate(d.key.checked_at)}.` : 'Nobody has checked its file yet.'}
          </p>
          {!d.key_pinned && (
            <div className="notice warn small" role="status" style={{ margin: '0 0 8px' }}>
              Until the key is pinned, an operator login can change it here. Pin it: set BACKUP_PUBLIC_KEY in the server&apos;s settings to <code style={{ overflowWrap: 'anywhere' }}>{d.key.public_key}</code>
            </div>
          )}
          <label className="btn">Check my key<input type="file" accept=".txt,text/plain" onChange={check} style={{ display: 'none' }} /></label>
          {checkSays && <div className={`notice small${checkSays.ok ? '' : ' warn'}`} role="status" style={{ marginTop: 8 }}>{checkSays.message}</div>}
          {d.key.source === 'page' && (
            <details style={{ marginTop: 10 }}>
              <summary className="small">Replace the key</summary>
              <p className="small">Pick the file of the key in use now, then a new key is made. Backups made before stay readable only with the old file, so keep it as long as they are kept.</p>
              {passFields}
              <div className="row wrap">
                <label className="btn sm">Pick the old key file<input type="file" accept=".txt,text/plain" onChange={proveOld} style={{ display: 'none' }} /></label>
                <button className="btn sm" onClick={lost}>The old key file is lost</button>
              </div>
            </details>
          )}
        </>
      )}
      {ask && (
        <div className="notice small" role="status" style={{ marginTop: 8 }}>
          <label className="f"><span>The passphrase of this key file</span><input type="password" autoComplete="off" autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && typedPassphrase()} /></label>
          <div className="row wrap" style={{ gap: 8 }}>
            <button className="btn sm primary" onClick={typedPassphrase}>Open the file</button>
            <button className="btn sm" onClick={() => (setAsk(null), setTyped(''))}>Cancel</button>
          </div>
        </div>
      )}
      {made && (
        <div className="notice small" role="status" style={{ marginTop: 8 }}>
          <p style={{ margin: 0 }}>Your browser saved <b>{made.fileName}</b> (key id {keyIdWords(made.keyId)}). Move it out of your Downloads folder, which is often copied to a cloud service by itself, and keep it in two safe places, for example a password manager and a USB stick. Without it no backup can be read, and nobody at GrowSigning can recover it.</p>
          <label className="row" style={{ margin: '8px 0', gap: 8 }}><input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} /> I have the file in two safe places.</label>
          {d.code_needed && <CodeField id="backup-key-code" value={code} onChange={setCode} either />}
          <div className="row wrap">
            <button className="btn primary sm" disabled={!saved || busy || (d.code_needed && !code.trim())} onClick={useKey}>Use this key</button>
            <button className="btn sm" onClick={() => download(made.fileName, made.fileText)}>Save the file again</button>
            <button className="btn sm" onClick={reset}>Cancel</button>
          </div>
        </div>
      )}
      {d.old_keys.length > 0 && <p className="muted small" style={{ marginTop: 8 }}>Keys used before: {d.old_keys.map((k) => `${k.id_words} (until ${fmtDate(k.until)})`).join('; ')}. Backups made then open only with those files.</p>}
      {d.signer && <p className="muted small" style={{ marginTop: 8, overflowWrap: 'anywhere' }}>This server signs each backup with its signing key {d.signer}. It is written in key files made here; a restore uses it to tell this server&apos;s copies from copies made by someone else.</p>}

      <div className="row between wrap" style={{ marginTop: 14 }}>
        <h3 style={{ margin: 0 }}>Last runs</h3>
        <button className="btn sm" disabled={busy || d.running || !d.on || !d.key} onClick={runNow}>{d.running ? 'Running' : 'Back up now'}</button>
      </div>
      {d.runs.length === 0 ? <p className="muted small">No run yet.</p> : (
        <ul className="rules" style={{ marginTop: 8 }}>
          {d.runs.map((r) => (
            <li key={r.id}>
              <b>{STATUS[r.status]}</b> · {fmtDate(r.started_at, true)}{r.bytes !== null ? ` · ${mb(r.bytes)}` : ''}{r.files !== null ? ` · ${r.files} files` : ''}{r.status === 'ok' ? (r.write_once ? ' · locked' : ' · not locked') : ''}
              {r.object && <div className="muted small" style={{ overflowWrap: 'anywhere' }}>{r.object}{r.key_id ? ` · key ${keyIdWords(r.key_id)}` : ''}</div>}
              {r.lock_words && <div className="small">{r.lock_words}</div>}
              {r.error && <div className="small">{r.error}</div>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
